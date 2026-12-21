import type {Event} from "nostr-tools"
import {describe, expect, it} from "vitest"

import {MAX_PUBLISHERS, Outboxes, publishers} from "./outboxes"
import type {AnnouncementRecord} from "./types"

const a = "a".repeat(64)
const b = "b".repeat(64)
const now = 1800000000
const relay = "wss://outbox.example.org/"
const second = "wss://other.example.org/"
const include = () => false

function list(tags: string[][], overrides: Partial<Event> = {}): Event {
  return {kind: 10002, created_at: now, id: b, pubkey: a, content: "", sig: "", tags, ...overrides}
}

describe("publisher outboxes", () => {
  it("uses the signer of each record and ignores targets and encrypted signaling hints", () => {
    const keys = publishers([
      {authorPubkey: a, targetNpub: a, source: "owner"},
      {authorPubkey: b, targetNpub: "c".repeat(64), source: "post"},
      {authorPubkey: b, source: "overlay", overlay: {signalRelays: [relay]}},
    ] as AnnouncementRecord[])
    expect([...keys]).toEqual([a, b])
    const outboxes = new Outboxes()
    outboxes.add(list([["r", relay]], {kind: 10050}), now)
    expect(outboxes.routes(keys, now, include).size).toBe(0)
  })

  it("groups shared write relays and excludes unsafe, read-only and already covered relays", () => {
    const outboxes = new Outboxes()
    outboxes.add(list([
      ["r", relay], ["r", relay.toUpperCase(), "write"], ["r", second, "write"],
      ["r", "wss://read.example.org", "read"], ["r", "wss://localhost"], ["r", "wss://127.0.0.1"],
      ["r", "wss://me:password@other.example.org"], ["r", "ws://insecure.example.org"],
      ["r", "wss://unsafe.example.org/#secret"],
    ]), now)
    outboxes.add(list([["r", relay, "write"]], {pubkey: b}), now)
    expect(outboxes.lists.get(a)?.relays).toEqual([relay, second])
    expect(outboxes.routes(new Set([a,b]), now, (url) => url === second)).toEqual(new Map([[relay, [a,b]]]))
    expect(outboxes.routes(new Set([a]), now, include).get(relay)).toEqual([a])
  })

  it("makes room for a new signer when a previous session filled the list cache", () => {
    const lists = Array.from({length: MAX_PUBLISHERS}, (_, i) => ({
      pubkey: i.toString(16).padStart(64, "0"), eventId: b, createdAt: now, relays: [relay],
    }))
    const outboxes = new Outboxes(lists)
    outboxes.add(list([["r", second]]), now)
    expect(outboxes.lists.size).toBe(MAX_PUBLISHERS)
    expect(outboxes.lists.has(lists[0].pubkey)).toBe(false)
    expect(outboxes.lists.get(a)?.relays).toEqual([second])
  })

  it("keeps the lower ID at equal time and restores an expired winner without accepting a replay", () => {
    const outboxes = new Outboxes()
    const original = list([["r", relay]])
    outboxes.add(original, now)
    outboxes.add(list([["r", second], ["expiration", String(now + 1)]], {id: a}), now)
    const keys = new Set([a])
    expect([...outboxes.routes(keys, now, include).keys()]).toEqual([second])
    const restored = new Outboxes([...outboxes.lists.values()])
    restored.add(original, now + 1)
    expect(restored.routes(keys, now + 1, include).size).toBe(0)
  })
})
