import {generateSecretKey, nip19, type Event} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import {signedServices} from "../test/adverts"
import {clearDirectoryState, db, loadDirectoryState, saveDirectoryState} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryRecords, MAX_DIRECTORY_KEYS} from "./directoryRecords"
import {MAX_ITEMS_PER_EVENT, normalizeAnnouncementEvent} from "./normalize"
import {DISCOVERY_KIND, OVERLAY_ID} from "./types"

const author = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
const target = nip19.npubEncode(author)
const other = "b".repeat(64)
const address = (pubkey: string) => `${DISCOVERY_KIND}:${pubkey}:${OVERLAY_ID}`

// The relay client verifies signatures before the index receives an event.
function advert(sequence: number, pubkey = author, addr = "library.example:2121"): Event {
  return {
    id: sequence.toString(16).padStart(64, "0"), pubkey, sig: "", kind: DISCOVERY_KIND,
    created_at: sequence, tags: [["d", OVERLAY_ID]],
    content: JSON.stringify({identifier: OVERLAY_ID, version: 1, endpoints: [{transport: "udp", addr}]}),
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
  it("counts new listings once and updates only the affected node on replacement", () => {
    const index = new DirectoryIndex()
    expect(index.ingest(advert(1))).toBe(1)
    expect(index.ingest(advert(1))).toBe(0)
    expect(index.revision).toBe(1)
    expect(index.ingest(advert(2, other, "garden.example:2121"))).toBe(1)
    const unchanged = index.entries.get(nip19.npubEncode(other))
    expect(index.ingest(advert(3, author, "bakery.example:2121"))).toBe(0)
    expect(index.entries.get(nip19.npubEncode(other))).toBe(unchanged)
    expect(index.search("Library")).toEqual([])
    expect(index.search("Bakery", "nodes")).toMatchObject([{npub: target, overlayEndpoints: "UDP bakery.example:2121"}])
    expect(index.search("Bakery", "services")).toEqual([])
    expect(index.ingest(advert(4, author, "coffee.example:2121"))).toBe(0)
    expect(index.revision).toBe(4)
    expect(index.search("Bakery")).toEqual([])
    expect(index.search("Coffee", "nodes")).toMatchObject([{npub: target}])
  })

  it("never allocates records or revision markers for unsupported kind 37195 addresses", async () => {
    const index = new DirectoryIndex()
    const old = [["npub", target], ["service", "https", "443", "/books"]]
    for (const tags of [
      [], old, [["d", "catalog"], ...old], [["d", "catalog"], ...old, ["d", OVERLAY_ID]],
      [["d", "unrelated"]], [["d", "catalog"], ["note", "x".repeat(32_769)]],
    ]) {
      expect(index.ingest({...advert(1), tags})).toBe(0)
    }
    expect(index.records.active.size).toBe(0)
    expect(index.records.removed.size).toBe(0)
    expect(index.revision).toBe(0)
    expect(index.search("")).toEqual([])
    const write = vi.spyOn(db.meta, "put")
    await index.flush()
    expect(write).not.toHaveBeenCalled()
  })

  it("uses the lowest event ID for equal timestamps in either arrival order", () => {
    for (const order of [[3, 5], [5, 3]]) {
      const index = new DirectoryIndex()
      for (const sequence of order) index.ingest({...advert(sequence), created_at: 4})
      expect(index.records.active.get(address(author))?.eventId).toBe(advert(3).id)
      expect(index.ingest(advert(2))).toBe(0)
    }
  })

  it("keeps the surviving source of a shared listing after the owner withdraws it", () => {
    const index = new DirectoryIndex()
    const key = generateSecretKey()
    const now = Math.floor(Date.now() / 1000)
    const owner = signedServices(key, now, [{name: "Library", protocol: "https", port: 443, path: "/books"}])
    const mention = {...post(2), content: `https://${nip19.npubEncode(owner.pubkey)}.fips/books`}
    expect(index.ingest(owner)).toBe(1)
    expect(index.ingest(mention)).toBe(0)
    expect(index.ingest(mention)).toBe(0)
    expect(index.revision).toBe(2)
    expect(index.search("", "services")[0].ownerService?.eventId).toBe(owner.id)
    index.ingest(signedServices(key, now + 1, []))
    expect(index.search("")).toMatchObject([{
      badges: ["community mention"],
      postSources: [{eventId: mention.id, authorPubkey: mention.pubkey, createdAt: 2, owner: false}],
    }])
    expect(index.search("Library")).toEqual([])
  })

  it("uses only post addresses, authors and dates in Mentions, including after reload and expiry", () => {
    vi.useFakeTimers({toFake: ["Date"]})
    const now = Math.floor(Date.now() / 1000)
    const key = generateSecretKey()
    const owner = signedServices(key, now, [
      {name: "Library", description: "Manuscripts", protocol: "https", port: 443, path: "/books"},
      {name: "Chat", protocol: "wss", port: 9443, path: "/chat"},
    ])
    const host = nip19.npubEncode(owner.pubkey) + ".fips"
    const mention = {...post(2), content: `https://${host}/books`, tags: [["expiration", String(now + 1)]]}
    const newer = {...post(3), pubkey: owner.pubkey, content: `wss://${host}/relay`}
    const index = new DirectoryIndex()
    for (const event of [mention, newer, owner, advert(4, owner.pubkey)]) index.ingest(event)

    const restored = new DirectoryIndex([...index.records.active.values()])
    for (const directory of [index, restored]) {
      expect(directory.search("", "mentions")).toMatchObject([
        {url: newer.content, postSources: [{owner: true}]},
        {url: mention.content, postSources: [{owner: false}]},
      ])
      expect(directory.search("Manuscripts", "mentions")).toEqual([])
      expect(directory.search("Library", "mentions")).toEqual([])
      expect(directory.search("443", "mentions")).toEqual([])
      expect(directory.search("443")[0].ownerService?.name).toBe("Library")
      expect(directory.search("books", "mentions")[0].ownerService).toBeUndefined()
      expect(directory.search("Library")[0]).toMatchObject({
        url: `https://${host}:443/books`, ownerService: {name: "Library"},
      })
    }

    vi.setSystemTime((now + 1) * 1000)
    restored.expire()
    expect(restored.search("", "mentions")).toMatchObject([{url: newer.content}])
    expect(restored.search("Library")[0].postSources).toBeUndefined()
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

  it("limits event size, overlay lists and post URLs", () => {
    const records = new DirectoryRecords()
    expect(records.apply({...post(1), content: post(1).content + "x".repeat(32_769)})).toBe(false)
    expect(records.apply({...advert(2), tags: [["d", "x".repeat(512)]]})).toBe(false)
    expect(records.removed.size).toBe(0)
    expect(records.apply({...advert(3), tags: [...advert(3).tags, Array(65).fill("a")]})).toBe(true)
    expect(records.active.size).toBe(0)
    const items = Array.from({length: MAX_ITEMS_PER_EVENT + 1}, (_, i) => String(i + 1))
    records.apply({
      ...advert(5),
      content: JSON.stringify({
        identifier: OVERLAY_ID, version: 1,
        endpoints: items.map((addr) => ({transport: "tcp", addr})), signalRelays: items,
      }),
    })
    records.apply({...post(6), content: items.map((id) => `https://${target}.fips/${id}`).join(" ")})
    const [overlay, website] = records.active.values()
    expect(overlay.overlay?.endpoints).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(overlay.overlay?.signalRelays).toHaveLength(MAX_ITEMS_PER_EVENT)
    expect(website.services).toHaveLength(MAX_ITEMS_PER_EVENT)
  })

  it("accepts newer revisions at capacity without evicting records or removing replay protection", () => {
    const eventId = advert(1).id
    const removed = Array.from({length: MAX_DIRECTORY_KEYS - 1}, (_, i) => ({
      id: address(i.toString(16).padStart(64, "0")), eventId, createdAt: 1,
    }))
    const records = new DirectoryRecords([], removed)
    expect(records.apply(advert(2))).toBe(true)
    expect(records.apply(advert(3, other))).toBe(false)
    expect(records.apply(post(4))).toBe(false)
    expect(records.apply({...advert(5), tags: [["d", "new"]]})).toBe(false)
    expect(records.apply(advert(6))).toBe(true)
    expect(records.apply(advert(7, "0".repeat(64)))).toBe(true)
    expect(records.active.size).toBe(2)
    expect(records.removed.size).toBe(MAX_DIRECTORY_KEYS - 2)
  })
})

describe("incremental persistence", () => {
  beforeEach(clearDirectoryState)

  it("only writes changed keys and retries the latest value after a transaction fails", async () => {
    const index = new DirectoryIndex()
    index.ingest(advert(1))
    index.ingest(advert(2, other))
    await index.flush()
    const clear = vi.spyOn(db.announcements, "clear")
    const writes = vi.spyOn(db.announcements, "bulkPut")
    await index.flush()
    expect(writes).not.toHaveBeenCalled()

    index.ingest(advert(3))
    vi.spyOn(db.meta, "put").mockImplementationOnce(() => { throw new Error("quota") })
    await expect(index.flush()).rejects.toThrow("quota")
    expect((await db.announcements.get(address(author)))?.createdAt).toBe(1)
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
    expect(restored.ingest(advert(4))).toBe(1)
    await restored.flush()
    expect(await db.revisions.count()).toBe(0)
    expect((await db.announcements.toArray())[0].createdAt).toBe(4)
  })

  it("keeps oversized replacements and withdrawals from being replayed after reload", async () => {
    const index = new DirectoryIndex()
    index.ingest(advert(1))
    await index.flush()
    index.ingest({...advert(3), content: "x".repeat(32_769)})
    index.ingest({...advert(4, other), tags: [...Array(256).fill(["t", "fips"]), ["d", OVERLAY_ID]]})
    expect(index.entries.size).toBe(0)
    expect(index.ingest(advert(2))).toBe(0)
    await index.flush()

    const {announcements, syncState} = await loadDirectoryState()
    expect(announcements).toEqual([])
    expect(syncState?.removed).toEqual([
      {id: address(author), eventId: advert(3).id, createdAt: 3},
      {id: address(other), eventId: advert(4).id, createdAt: 4},
    ])
    const restored = new DirectoryIndex(announcements, syncState?.removed)
    expect(restored.ingest(advert(2))).toBe(0)
    expect(restored.ingest(advert(1, other))).toBe(0)
    expect(restored.search("")).toEqual([])
    expect(restored.ingest(advert(5))).toBe(1)
  })

  it("ignores legacy rows written by an older tab after the cache upgrade", async () => {
    const row = {
      authorPubkey: author, authorNpub: target, targetNpub: target, eventId: advert(1).id, createdAt: 1,
      alias: "Legacy", services: [{name: "https", port: "443"}], tags: [["d", "catalog"], ["npub", target]],
    }
    await db.table("announcements").bulkPut([
      {...row, id: `${author}:${target}`},
      {...row, source: "announcement", id: `37195:${author}:catalog`},
    ])
    await db.revisions.put({id: `${address(author)}:catalog`, eventId: advert(2).id, createdAt: 2})
    const {announcements, syncState} = await loadDirectoryState()
    const index = new DirectoryIndex(announcements, syncState?.removed)
    expect(index.records.active.size).toBe(0)
    expect(index.records.removed.size).toBe(0)
    expect(index.search("")).toEqual([])
    expect(index.ingest(advert(3))).toBe(1)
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
