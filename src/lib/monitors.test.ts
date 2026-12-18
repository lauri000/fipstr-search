import type {Event} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import {MONITOR_KEYS, MONITOR_RELAYS, monitorFilters, Monitors, publicRelay} from "./monitors"

const now = 1_800_000_000
const relay = "wss://relay.example.org/"
const [first, second] = MONITOR_KEYS

function report(tags: string[][] = [], overrides: Partial<Event> = {}): Event {
  return {
    id: "c".repeat(64), sig: "0".repeat(128), kind: 30166, pubkey: first,
    content: "", created_at: now - 60,
    tags: [["d", relay], ["rtt-read", "27"], ...tags],
    ...overrides,
  }
}

describe("automatic relay URL policy", () => {
  it("normalizes default ports, hostname case, root and relay paths", () => {
    expect(publicRelay("WSS://Relay.Example.org:443")).toBe(relay)
    expect(publicRelay(relay + "relay//Room")).toBe(relay + "relay/Room")
  })

  it("rejects non-public destinations, credentials and ambiguous URLs", () => {
    for (const raw of [
      "ws://relay.example.org", "https://relay.example.org", "relay.example.org",
      "wss://user@relay.example.org", "wss://@relay.example.org", "wss://relay.example.org:8080",
      relay + "?token=abc", relay + "#", relay + "a\nb", relay + "x".repeat(512),
      "wss://relay.example.org\\@localhost/", "wss://bad..example.org", "wss://localhost.",
      ...["localhost", "myhost", "lan.local", "example.internal", "office.lan", "host.home.arpa",
        "v3.onion", "npub1abc.fips", "relay.i2p", "127.1", "2130706433", "0x7f000001", "0x7f.1",
        "127.0.0.1", "192.168.0.1", "169.254.169.254", "8.8.8.8", "[::1]", "[::ffff:127.0.0.1]",
        "169-254-169-254.sslip.io", "127.0.0.1.nip.io", "localtest.me", "relay.lvh.me",
      ].map((host) => "wss://" + host),
    ]) expect(publicRelay(raw), raw).toBeUndefined()
  })
})

describe("trusted NIP-66 reports", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1000)
  })
  afterEach(() => vi.useRealTimers())

  it("queries announcements independently of bounded history for each configured monitor", () => {
    expect(MONITOR_RELAYS).toEqual(["wss://relay.nostr.watch/"])
    expect(new Set(MONITOR_KEYS).size).toBe(2)
    expect(monitorFilters(now)).toEqual([
      {kinds: [10166], authors: MONITOR_KEYS, limit: 2},
      ...MONITOR_KEYS.map((key) => ({kinds: [30166], authors: [key], since: now - 86400, limit: 2000})),
    ])
  })

  it("uses only trusted fresh read reports, even without an announcement", () => {
    for (const invalid of [
      report([], {pubkey: "1".repeat(64)}),
      report([], {kind: 10050}),
      report([], {created_at: now + 61}),
      report([], {created_at: now - 86400}),
      report([["expiration", String(now)]]),
      report([], {tags: [["d", relay], ["rtt-open", "10"]]}),
      report([], {tags: [["d", relay], ["rtt-read", "10abc"]]}),
      report([], {tags: [["d", "wss://127.0.0.1"], ["rtt-read", "33"]]}),
      report([], {tags: [["d", "a".repeat(64)], ["rtt-read", "33"]]}),
      report([], {content: "a".repeat(8193)}),
      report(Array.from({length: 129}, () => ["N", "1"])),
    ]) {
      expect(new Monitors([invalid]).candidates(now).size).toBe(0)
    }
    const monitors = new Monitors([report([["R","!auth"], ["R","!payment"], ["R","writes"]])])
    expect(monitors.candidates(now).get(relay)).toEqual({search: false})
  })

  it("bounds each monitor separately and frees space after the history window", () => {
    const monitors = new Monitors()
    for (let i = 0; i < 2001; i++) {
      monitors.add(report([], {tags: [["d", `wss://relay${i}.example.org`], ["rtt-read", "27"]]}))
    }
    monitors.add(report([], {pubkey: second}))
    expect(monitors.snapshot().length).toBe(2001)
    expect(monitors.candidates(now).get(relay)).toBeDefined()
    vi.setSystemTime((now + 86400) * 1000)
    monitors.add(report([], {created_at: now + 86400}))
    expect(monitors.candidates(now + 86400).size).toBe(1)
  })

  it("uses three monitor intervals, but never more than one day", () => {
    const announcement = report([], {kind: 10166, created_at: now - 35 * 86400, tags: [["frequency","14400"]]})
    const monitors = new Monitors([announcement, report([["N", "50"]], {created_at: now})])
    expect(monitors.candidates(now + 43199).get(relay)?.search).toBe(true)
    expect(monitors.candidates(now + 43200).size).toBe(0)
    monitors.add({...announcement, created_at: now, tags: [["frequency", "999999"]]})
    expect(monitors.candidates(now + 86400).size).toBe(0)
  })

  it("deduplicates monitors, uses NIP-11 search information and ignores stale restrictions", () => {
    const monitors = new Monitors([
      report([["R", "auth"], ["expiration", String(now + 10)]]),
      report([], {
        pubkey: second, tags: [["d", "WSS://Relay.Example.org:443"], ["rtt-read", "0"]],
        content: JSON.stringify({supported_nips: [1, 50], limitation: {restricted_writes: true}}),
      }),
    ])
    expect(monitors.blocked(relay, now)).toBe(true)
    expect(monitors.candidates(now).size).toBe(0)
    expect(monitors.candidates(now + 10)).toEqual(new Map([[relay, {search: true}]]))
  })

  it("honors fresh restrictions even if another monitor reports access", () => {
    for (const blocked of [
      report([["n", "tor"]]), report([["R", "payment"]]), report([["T", "PrivateInbox"]]),
      report([["k", "1059"]]), report([["k", "!37195"], ["k", "!30078"], ["k", "!1"]]),
      report([], {content: JSON.stringify({limitation: {auth_required: true}})}),
      report([], {content: JSON.stringify({limitation: {payment_required: true}})}),
    ]) {
      const monitors = new Monitors([report([["N", "50"]], {pubkey: second}), blocked])
      expect(monitors.blocked(relay, now)).toBe(true)
      expect(monitors.candidates(now).size).toBe(0)
    }
  })

  it("retains the lowest ID on a tie and prevents replay after expiration and cache restoration", () => {
    const older = report([["N", "50"]])
    const winner = report([["expiration", String(now + 3)]], {id: "a".repeat(64)})
    const monitors = new Monitors([older, winner, older])
    expect(monitors.candidates(now).get(relay)).toEqual({search: false})
    const restored = new Monitors(structuredClone(monitors.snapshot()))
    restored.add(older)
    expect(restored.candidates(now + 3).size).toBe(0)
    restored.add(report([["N", "50"]], {created_at: now}))
    expect(restored.candidates(now + 3).get(relay)).toEqual({search: true})
  })
})
