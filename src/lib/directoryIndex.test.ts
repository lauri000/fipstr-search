import {nip19, type Event} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import {clearDirectoryState, db, loadDirectoryState, saveDirectoryState} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryRecords, MAX_DIRECTORY_KEYS} from "./directoryRecords"
import {announcementKey, MAX_ITEMS_PER_EVENT, normalizeAnnouncementEvent} from "./normalize"
import {DISCOVERY_KIND} from "./types"

const author = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
const target = nip19.npubEncode(author)
const other = nip19.npubEncode("b".repeat(64))

// The relay client verifies signatures before the index receives an event.
function advert(sequence: number, npub = target, alias = "Library", key = "a"): Event {
  return {
    id: sequence.toString(16).padStart(64, "0"), pubkey: author, sig: "", kind: DISCOVERY_KIND,
    created_at: sequence, content: "",
    tags: [["d", key], ["npub", npub], ["alias", alias], ["service", "https", "443", "/books"]],
  }
}

function post(sequence: number): Event {
  return {...advert(sequence), kind: 1, tags: [], content: `https://${target}.fips/books`}
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("incremental directory index", () => {
  it("counts new listings once and updates the previous and new targets of a replacement", () => {
    const index = new DirectoryIndex()
    const third = nip19.npubEncode("c".repeat(64))
    expect(index.ingest(advert(1))).toBe(2)
    expect(index.ingest(advert(1))).toBe(0)
    expect(index.revision).toBe(1)
    expect(index.ingest(advert(2, third, "Garden", "b"))).toBe(2)
    const unchanged = index.entries.get(third)
    expect(index.ingest(advert(3, other, "Bakery"))).toBe(2)
    expect(index.entries.get(third)).toBe(unchanged)
    expect(index.entries.has(target)).toBe(false)
    expect(index.search("Library")).toEqual([])
    expect(index.search("Bakery", author, ["services"])).toMatchObject([
      {npub: other, url: `https://${other}.fips:443/books`, announcedByViewer: true},
    ])
    expect(index.ingest(advert(4, other, "Coffee"))).toBe(0)
    expect(index.revision).toBe(4)
    expect(index.search("Bakery")).toEqual([])
    expect(index.search("Coffee", "d".repeat(64), ["nodes"])).toMatchObject([{announcedByViewer: false}])
  })

  it("uses the lowest event ID for equal timestamps in either arrival order", () => {
    for (const order of [[3, 5], [5, 3]]) {
      const index = new DirectoryIndex()
      for (const sequence of order) index.ingest({...advert(sequence), created_at: 4})
      expect(index.entries.get(target)?.canonicalEventId).toBe(advert(3).id)
      expect(index.ingest(advert(2))).toBe(0)
    }
  })

  it("keeps the surviving source of a shared listing after the owner withdraws it", () => {
    const index = new DirectoryIndex()
    const mention = {...post(2), pubkey: "b".repeat(64)}
    expect(index.ingest(advert(1))).toBe(2)
    expect(index.ingest(mention)).toBe(0)
    expect(index.ingest(mention)).toBe(0)
    expect(index.revision).toBe(2)
    expect(index.search("", author, ["services"])[0].announcedByViewer).toBe(true)
    index.ingest({...advert(3), tags: [["d", "a"]]})
    expect(index.search("", author)).toMatchObject([{
      announcedByViewer: false, canReannounce: false, badges: ["community mention"],
      postSources: [{eventId: mention.id, authorPubkey: mention.pubkey, createdAt: 2, owner: false}],
    }])
    expect(index.search("Library")).toEqual([])
  })

  it("expires at the NIP-40 boundary and leaves only the addressable revision", () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const index = new DirectoryIndex()
    for (const event of [advert(1), post(2)]) {
      event.tags.push(["expiration", String(110 + event.created_at)])
      index.ingest(event)
    }
    expect(index.nextExpiration()).toBe(111)
    vi.setSystemTime(111_000)
    index.expire()
    expect(index.nextExpiration()).toBe(112)
    expect(index.search("")).toHaveLength(1)
    vi.setSystemTime(112_000)
    index.expire()
    expect(index.search("")).toEqual([])
    expect(index.nextExpiration()).toBe(Infinity)
    expect(index.records.removed.size).toBe(1)
    expect(index.revision).toBe(4)
    index.expire()
    expect(index.revision).toBe(4)
  })

  it("limits event size, service lists, overlay lists and post URLs", () => {
    const records = new DirectoryRecords()
    expect(records.apply({...post(1), content: post(1).content + "x".repeat(32_769)})).toBe(false)
    expect(records.apply({...advert(2), tags: [["d", "x".repeat(512)]]})).toBe(false)
    expect(records.removed.size).toBe(0)
    expect(records.apply({...advert(3), tags: [...advert(3).tags, Array(65).fill("a")]})).toBe(true)
    expect(records.active.size).toBe(0)
    const event = advert(4)
    const items = Array.from({length: MAX_ITEMS_PER_EVENT + 1}, (_, i) => String(i + 1))
    event.tags.push(...items.map((port) => ["service", "http", port]))
    event.tags.push(...items.map((port) => ["transport", "udp", "test", port]))
    records.apply(event)
    records.apply({
      ...advert(5), tags: [["d", "fips-overlay-v1"]],
      content: JSON.stringify({
        identifier: "fips-overlay-v1", version: 1,
        endpoints: items.map((addr) => ({transport: "tcp", addr})), signalRelays: items,
      }),
    })
    records.apply({...post(6), content: items.map((id) => `https://${target}.fips/${id}`).join(" ")})
    const [human, overlay, website] = records.active.values()
    expect(human.services).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(human.transports).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(overlay.overlay?.endpoints).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(overlay.overlay?.signalRelays).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(website.services).toHaveLength(MAX_ITEMS_PER_EVENT)
  })

  it("accepts newer revisions at capacity without evicting records or removing replay protection", () => {
    const removed = Array.from({length: MAX_DIRECTORY_KEYS - 1}, (_, i) => ({
      id: announcementKey(author, String(i)), eventId: advert(1).id, createdAt: 1,
    }))
    const records = new DirectoryRecords([], removed)
    expect(records.apply(advert(2))).toBe(true)
    expect(records.apply(advert(3, other, "Other", "b"))).toBe(false)
    expect(records.apply(post(4))).toBe(false)
    expect(records.apply({...advert(5), tags: [["d", "new"]]})).toBe(false)
    expect(records.apply(advert(6, other))).toBe(true)
    expect(records.apply(advert(7, target, "Restored", "0"))).toBe(true)
    expect(records.active.size).toBe(2)
    expect(records.removed.size).toBe(MAX_DIRECTORY_KEYS - 2)
  })
})

describe("incremental persistence", () => {
  beforeEach(clearDirectoryState)

  it("only writes changed keys and retries the latest value after a transaction fails", async () => {
    const index = new DirectoryIndex()
    index.ingest(advert(1))
    index.ingest(advert(2, other, "Other", "b"))
    await index.flush()
    const clear = vi.spyOn(db.announcements, "clear")
    const writes = vi.spyOn(db.announcements, "bulkPut")
    await index.flush()
    expect(writes).not.toHaveBeenCalled()

    index.ingest(advert(3))
    vi.spyOn(db.meta, "put").mockImplementationOnce(() => { throw new Error("quota") })
    await expect(index.flush()).rejects.toThrow("quota")
    expect((await db.announcements.get(announcementKey(author, "a")))?.createdAt).toBe(1)
    index.ingest(advert(4))
    await index.flush()
    expect(clear).not.toHaveBeenCalled()
    expect(writes.mock.calls.map(([rows]) => rows.map(({createdAt}) => createdAt))).toEqual([[3], [4]])
    expect(await db.announcements.count()).toBe(2)
  })

  it("prevents stale tabs and late relay copies from reviving an expired winner after reload", async () => {
    const event = advert(3)
    const expiresAt = Math.floor(Date.now() / 1000) + 60
    event.tags.push(["expiration", String(expiresAt)])
    const current = normalizeAnnouncementEvent(event)!
    await saveDirectoryState([current], {})
    vi.useFakeTimers({toFake: ["Date"]})
    vi.setSystemTime(expiresAt * 1000)
    const index = new DirectoryIndex((await loadDirectoryState()).announcements)
    expect(index.entries.size).toBe(0)
    await index.flush()
    await saveDirectoryState([current], {})
    const {announcements, syncState} = await loadDirectoryState()
    expect(announcements).toEqual([])
    const restored = new DirectoryIndex(announcements, syncState?.removed)
    expect(restored.ingest(advert(2))).toBe(0)
    expect(restored.search("")).toEqual([])
    expect(restored.ingest(advert(4))).toBe(2)
    await restored.flush()
    expect(await db.revisions.count()).toBe(0)
    expect((await db.announcements.toArray())[0].createdAt).toBe(4)
  })

  it("keeps oversized replacements and withdrawals from being replayed after reload", async () => {
    const index = new DirectoryIndex()
    index.ingest(advert(1))
    await index.flush()
    index.ingest({...advert(3), content: "x".repeat(32_769)})
    index.ingest({...advert(4), tags: [...Array(256).fill(["t", "fips"]), ["d", "b"]]})
    expect(index.entries.size).toBe(0)
    expect(index.ingest(advert(2))).toBe(0)
    await index.flush()

    const {announcements, syncState} = await loadDirectoryState()
    expect(announcements).toEqual([])
    expect(syncState?.removed).toEqual([
      {id: announcementKey(author, "a"), eventId: advert(3).id, createdAt: 3},
      {id: announcementKey(author, "b"), eventId: advert(4).id, createdAt: 4},
    ])
    const restored = new DirectoryIndex(announcements, syncState?.removed)
    expect(restored.ingest(advert(2))).toBe(0)
    expect(restored.ingest(advert(1, other, "Other", "b"))).toBe(0)
    expect(restored.search("")).toEqual([])
    expect(restored.ingest(advert(5))).toBe(2)
  })

  it("rekeys old rows on hydration and persists the new key once", async () => {
    const record = normalizeAnnouncementEvent(advert(1))!
    await saveDirectoryState([{...record, id: "obsolete"}], {})
    const index = new DirectoryIndex((await loadDirectoryState()).announcements)
    expect(index.revision).toBe(1)
    await index.flush()
    const {announcements} = await loadDirectoryState()
    expect(announcements.map(({id}) => id)).toEqual([record.id])
    expect(new DirectoryIndex(announcements).revision).toBe(0)
  })
})
