import {nip19, type Event, type Filter} from "nostr-tools"
import {concat, NEVER, of, Subject, throwError} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import {checkResult, CONCURRENCY, HOUR, MINUTE} from "./crawl"
import {clearDirectoryState} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {Discovery} from "./discovery"
import * as cache from "./discoveryCache"
import {MONITOR_KEYS, MONITOR_RELAYS} from "./monitors"
import type {RelayClient} from "./relayClient"

const now = 1_800_000_000
const author = "a".repeat(64)
const target = nip19.npubEncode("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
const base = "wss://start.example.org/"
const extra = "wss://other.example.org/"
const outbox = "wss://write.example.org/"
const eose = of("EOSE" as const)
const live = concat(eose, NEVER)

// These observables stand in for the verified RelayClient boundary.
function fixture(kind: number, tags: string[][], overrides: Partial<Event> = {}): Event {
  return {kind, tags, pubkey: author, content: "", created_at: now, id: author, sig: "", ...overrides}
}
const report = (url: string, tags: string[][] = []) =>
  fixture(30166, [["d", url], ["rtt-read", "1"], ...tags], {pubkey: MONITOR_KEYS[0]})
const advert = fixture(37195, [["d", "fips-overlay-v1"]], {
  content: JSON.stringify({identifier: "fips-overlay-v1", version: 1, endpoints: [{transport: "udp", addr: "nat"}]}),
})
const relayList = fixture(10002, [["r", outbox, "write"], ["r", base], ["r", "wss://localhost"]])

let run: Discovery
let index: DirectoryIndex
let failed: ReturnType<typeof vi.fn>
let read: ReturnType<typeof vi.fn<RelayClient["read"]>>
let close: ReturnType<typeof vi.fn>
let cached: Awaited<ReturnType<typeof cache.loadDiscovery>>
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
function start(expanded = true) {
  run = new Discovery({read, close, backoff: () => 0}, index,
    {relays: [base], expanded, isolated: false}, vi.fn(), failed)
  run.start()
}
function visits(url: string) {
  return read.mock.calls.filter(([candidate]) => candidate === url).map(([, filters]) => filters)
}

describe("relay sessions", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1000)
    index = new DirectoryIndex()
    failed = vi.fn()
    close = vi.fn()
    read = vi.fn<RelayClient["read"]>((_url, _filters, keep) => keep ? live : eose)
    cached = {checks: [], lists: [], monitors: []}
    vi.spyOn(cache, "loadDiscovery").mockResolvedValue(cached)
    vi.spyOn(cache, "saveChecks").mockResolvedValue("")
    vi.spyOn(cache, "saveReports").mockResolvedValue("")
    vi.spyOn(cache, "saveOutboxes").mockResolvedValue("")
  })
  afterEach(() => {
    run.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("uses fixed discovery without loading automatic destinations unless requested", async () => {
    cached.monitors.push(report(extra))
    start(false)
    await tick(31 * MINUTE)
    expect(cache.loadDiscovery).not.toHaveBeenCalled()
    expect(visits(extra)).toHaveLength(0)
    // Renew an idle live feed after 15 minutes. Keep the last complete cursor.
    const fixed = visits("wss://offchain.pub/")
    expect(fixed).toHaveLength(3)
    expect(fixed[0][0].since).toBeUndefined()
    expect(fixed[1][0].since).toBe(now - 120)
    expect(fixed[2][0].since).toBeGreaterThan(now)
    expect(visits("wss://search.nos.today/")).toHaveLength(2)
    expect(visits(MONITOR_RELAYS[0])).toHaveLength(0)
  })

  it("retries a failed live feed and keeps bootstrap results when monitor storage and reports fail", async () => {
    vi.mocked(cache.loadDiscovery).mockRejectedValue(new Error("quota"))
    read.mockImplementation((url, _filters, keep) => {
      if (url === base && visits(base).length === 1 || MONITOR_RELAYS.includes(url)) return throwError(() => new Error())
      return keep ? concat(of(advert), live) : eose
    })
    start()
    await tick(4999)
    expect(failed).toHaveBeenCalled()
    expect(visits(base)).toHaveLength(1)
    expect(index.entries.size).toBe(1)
    await tick(1)
    expect(visits(base)).toHaveLength(2)
    expect(run.history.get(base)?.responded).toBe(true)
    expect(index.revision).toBe(1)
  })

  it("bounds active visits, fills released slots and cancels all remaining reads on stop", async () => {
    const pending = new Map<string, Subject<"EOSE">>()
    for (let i = 0; i < 10; i++) {
      const url = `wss://r${i}.example.org/`
      cached.monitors.push(report(url))
      pending.set(url, new Subject())
    }
    read.mockImplementation((url, _filters, keep) => pending.get(url) ?? (keep ? live : eose))
    start()
    await tick(10_000)
    const observed = () => [...pending.values()].filter((sub) => sub.observed)
    expect(observed()).toHaveLength(CONCURRENCY)
    observed()[0].complete()
    await tick(1000)
    expect(observed()).toHaveLength(CONCURRENCY)
    expect(run.progress).toMatchObject({checked: 1, active: CONCURRENCY})
    run.stop()
    const requests = read.mock.calls.length
    await tick(HOUR)
    expect(read).toHaveBeenCalledTimes(requests)
    expect(close).toHaveBeenCalledOnce()
    expect(observed()).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("queries a known signer through the write relay and uses a separate monitor search", async () => {
    index.ingest(advert)
    read.mockImplementation((url, filters, keep) => {
      if (keep) return live
      const kind = filters[0].kinds![0]
      if (kind === 30166) return concat(of(report(extra, [["N", "50"]])), eose)
      if (kind === 10002) return concat(of(relayList), eose)
      if (url === outbox) return concat(of(fixture(1, [["t", "fips"]], {
        content: `https://${target}.fips/docs`, id: "c".repeat(64),
      })), eose)
      return eose
    })
    start()
    await tick(6000)
    expect(visits(outbox)).toHaveLength(1)
    expect(visits(outbox)[0].every((f) => f.authors?.[0] === author)).toBe(true)
    expect(visits(extra).flat().map((f) => f.search).filter(Boolean)).toEqual([".fips"])
    expect(visits("wss://localhost/")).toHaveLength(0)
    expect(run.history.get(outbox)).toMatchObject({route: "outbox", responded: true, added: 1})
    expect(cache.saveReports).toHaveBeenCalled()
    expect(cache.saveOutboxes).toHaveBeenCalled()
    expect(cache.saveChecks).toHaveBeenCalled()
    expect(index.search("docs")[0].postSources?.[0].authorPubkey).toBe(author)
  })

  it("restores incremental cursors, counts only new IDs, and releases a temporary live subscription", async () => {
    const check = checkResult(extra, undefined, Date.now() - 3 * HOUR, true, 0, "monitor", true)
    cached.monitors.push(report(extra))
    cached.checks.push(check)
    const updates = new Subject<Event>()
    read.mockImplementation((url, _filters, keep) => url === extra
      ? keep ? concat(eose, updates) : concat(of(advert, advert), eose)
      : keep ? live : eose)
    start()
    await tick(3000)
    const first = visits(extra)[0]
    expect(first.find(f => f["#d"]?.includes("fips-services-v1"))).toEqual({
      kinds: [37195], "#d": ["fips-services-v1"], limit: 250,
    })
    expect(first.filter(f => !f["#d"]?.includes("fips-services-v1")).every(f => f.since === check.since)).toBe(true)
    expect(visits(extra)[1].every(f => f.since === now - 120)).toBe(true)
    expect(run.history.get(extra)).toMatchObject({added: 1, totalAdded: 1})
    expect(updates.observed).toBe(true)
    await tick(15 * MINUTE)
    expect(updates.observed).toBe(false)
    expect(run.history.get(extra)?.totalAdded).toBe(1)
    expect(visits(extra).length).toBeGreaterThanOrEqual(3)
  })

  it("uses a short delay when neither publisher lookup succeeds", async () => {
    index.ingest(advert)
    let attempts = 0
    read.mockImplementation((_url, batch, keep) => {
      if (batch[0].kinds?.includes(10002)) {
        attempts++
        return attempts <= 2 ? throwError(() => new Error()) : eose
      }
      return keep ? live : eose
    })
    start()
    await tick(59_000)
    expect(attempts).toBe(2)
    await tick(2 * MINUTE)
    expect(attempts).toBe(4)
  })

  it("keeps each request scoped to at most 64 signers on a shared outbox", async () => {
    for (let n = 0; n < 65; n++) {
      const pubkey = n.toString(16).padStart(64, "0")
      index.ingest({...advert, pubkey, id: pubkey})
      cached.lists.push({pubkey, eventId: pubkey, createdAt: now, relays: [outbox]})
    }
    start()
    await tick(3000)
    const batches = visits(outbox)
    expect(batches).toHaveLength(2)
    expect(batches.map(([filter]) => filter.authors?.length)).toEqual([64, 1])
    expect(batches.every((filters) => filters.every((filter) => filter.authors?.length))).toBe(true)
  })

  it("rechecks expired reports and publisher lists before connecting or retaining a live feed", async () => {
    index.ingest(advert)
    const other = "wss://ending.example.org/"
    // The next visit is due two seconds from now, one second after expiration.
    for (const url of [outbox, extra]) {
      cached.checks.push(checkResult(url, undefined, Date.now() - 2 * HOUR + 2000, true, 0, "monitor", true))
    }
    cached.lists.push({pubkey: author, eventId: author, createdAt: now, expiresAt: now + 1, relays: [outbox]})
    cached.monitors.push(report(extra, [["expiration", String(now + 1)]]), report(other, [["expiration", String(now + 4)]]))
    const held = new Subject<Event>()
    read.mockImplementation((url, _batch, keep) => {
      if (url === other) return keep ? concat(eose, held) : concat(of({...advert, id: "c".repeat(64), pubkey: "b".repeat(64)}), eose)
      return keep ? live : eose
    })
    start()
    await tick(3000)
    expect(visits(outbox)).toHaveLength(0)
    expect(visits(extra)).toHaveLength(0)
    expect(held.observed).toBe(true)
    await tick(1000)
    expect(held.observed).toBe(false)
  })

  it("keeps the previous cursor when one query fails and retries a failed metadata write", async () => {
    const check = checkResult(extra, undefined, Date.now() - 3 * HOUR, true, 0, "monitor", true)
    cached.monitors.push(report(extra, [["N", "50"]]))
    cached.checks.push(check)
    vi.mocked(cache.saveChecks).mockRejectedValueOnce(new Error("disk"))
    read.mockImplementation((url, filters: Filter[], keep) =>
      url === extra && filters[0].search ? throwError(() => new Error()) : keep ? live : eose)
    start()
    await tick(11_000)
    expect(run.history.get(extra)?.since).toBe(check.since)
    expect(cache.saveChecks).toHaveBeenCalledTimes(2)
  })
})

it("restores recent relay evidence from IndexedDB and drops old checks", async () => {
  await clearDirectoryState()
  const check = checkResult(extra, undefined, Date.now(), true, 2, "monitor", true)
  const fresh = {...report(extra), created_at: Math.floor(Date.now() / 1000)}
  const list = {pubkey: author, eventId: author, createdAt: now, relays: [outbox]}
  await cache.saveReports([fresh])
  await cache.saveOutboxes([list])
  await cache.saveChecks([check, {...check, url: base, checkedAt: Date.now() - 8 * 24 * HOUR}])
  expect(await cache.loadDiscovery()).toEqual({monitors: [fresh], lists: [list], checks: [check]})
})
