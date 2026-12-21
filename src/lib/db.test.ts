import Dexie from "dexie"
import {finalizeEvent, nip19} from "nostr-tools"
import {beforeEach, describe, expect, it, vi} from "vitest"

import {signedOverlay, signedServices} from "../test/adverts"
import {clearDirectoryState, db, loadDirectoryState, saveDirectoryState, saveRelaySettings, RELAYS_META_KEY, SYNC_STATE_META_KEY} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {normalizeAnnouncementEvent} from "./normalize"
import type {SyncState} from "./types"

const key = new Uint8Array(32).fill(1)
const overlay = normalizeAnnouncementEvent(signedOverlay(key, 10, "example.test:2121"))!

describe("directory persistence", () => {
  beforeEach(async () => {
    await clearDirectoryState()
  })

  it("persists only source records and sync metadata as authoritative directory state", async () => {
    const syncState: SyncState = {lastSyncAt: 123}

    await saveDirectoryState([overlay], syncState)

    const savedState = await loadDirectoryState()
    const metaKeys = (await db.meta.toArray()).map((record) => record.key)

    expect(savedState.announcements).toHaveLength(1)
    expect(savedState.syncState).toEqual(syncState)
    expect("nodes" in savedState).toBe(false)
    expect("searchIndex" in savedState).toBe(false)
    expect(metaKeys).toContain(SYNC_STATE_META_KEY)
    expect(metaKeys).not.toContain("search-index")
  })

  it("preserves relay settings and updates expanded discovery separately", async () => {
    const relays = ["wss://example.test/"]
    await saveRelaySettings(relays, true)
    expect(await loadDirectoryState()).toMatchObject({relays, expanded: true})
    await saveRelaySettings([], false)
    await saveRelaySettings(relays)
    expect(await loadDirectoryState()).toMatchObject({relays, expanded: false})
  })

  it("moves version 3 revision markers into separate rows without losing cached data or settings", async () => {
    await db.delete()
    const old = new Dexie(db.name)
    old.version(3).stores({announcements: "&id, targetNpub, authorPubkey, createdAt", meta: "&key"})
    const removed = [{id: `30078:${overlay.authorPubkey}:fips-exit`, eventId: "2".repeat(64), createdAt: 12}]
    const relays = ["wss://example.test/"]
    await old.table("announcements").put(overlay)
    await old.table("meta").bulkPut([
      {key: SYNC_STATE_META_KEY, value: {lastSyncAt: 123, removed}},
      {key: RELAYS_META_KEY, value: relays},
      {key: "search-index", value: {}},
    ])
    old.close()
    await db.open()

    expect(await loadDirectoryState()).toMatchObject({
      announcements: [overlay], syncState: {lastSyncAt: 123, removed}, relays,
    })
    expect(await db.revisions.toArray()).toEqual(removed)
    expect((await db.meta.get(SYNC_STATE_META_KEY))?.value).toEqual({lastSyncAt: 123})
    expect(await db.meta.get("search-index")).toBeUndefined()
  })

  it("removes tagged listings and their markers from v5 while retaining the other sources and settings", async () => {
    await db.delete()
    const old = new Dexie(db.name)
    old.version(5).stores({announcements: "&id, targetNpub, authorPubkey, createdAt", meta: "&key", revisions: "&id"})
    const now = Math.floor(Date.now() / 1000)
    const owner = signedServices(key, now, [{name: "Library", protocol: "https", port: 443}])
    const npub = nip19.npubEncode(owner.pubkey)
    const index = new DirectoryIndex([overlay])
    index.ingest(owner)
    index.ingest(finalizeEvent({kind: 1, created_at: now, content: `https://${npub}.fips/`, tags: []}, key))
    index.ingest(finalizeEvent({kind: 30078, created_at: now, content: "",
      tags: [["d", "fips-exit"], ["v", "1"], ["access", "open"], ["expiration", String(now + 600)]]}, key))

    const retired = {
      id: `37195:${owner.pubkey}:catalog`, authorPubkey: owner.pubkey, targetNpub: npub,
      alias: "Retired", tags: [["d", "catalog"], ["npub", npub], ["service", "https", "443"]],
      eventId: "3".repeat(64), createdAt: now, services: [{name: "https", protocol: "https", port: "443"}],
    }
    await old.table("announcements").bulkPut([
      ...index.records.active.values(), {...retired, source: "announcement"}, {...retired, id: `${owner.pubkey}:${npub}`},
    ])
    const other = "b".repeat(64)
    const markers = [`30078:${other}:fips-exit`, `37195:${other}:fips-overlay-v1`, `37195:${other}:fips-services-v1`]
      .map(id => ({id, eventId: "4".repeat(64), createdAt: now}))
    const obsolete = ["", "catalog", "fips-exit", "catalog:fips-services-v1"]
      .map(d => ({...markers[0], id: `37195:${other}:${d}`}))
    await old.table("revisions").bulkPut([...markers, ...obsolete])
    const relays = ["wss://saved.example/"]
    await old.table("meta").bulkPut([{key: RELAYS_META_KEY, value: relays}, {key: "expanded", value: true}])
    old.close()

    await db.open()
    expect(await db.announcements.count()).toBe(4)
    expect(await db.revisions.toArray()).toEqual(markers)
    const {announcements, syncState, ...settings} = await loadDirectoryState()
    expect(settings).toEqual({relays, expanded: true})
    const restored = new DirectoryIndex(announcements, syncState?.removed)
    expect(restored.search("")).toEqual(index.search(""))
    expect(restored.search("Retired")).toEqual([])
  })
})

describe("relay mode cache isolation", () => {
  it.each([
    ["", "", "fips-node-search-discovery"],
    ["1", "", "fips-node-search-discovery-local"],
    ["", "1", "fips-node-search-discovery-test"],
    ["1", "1", "fips-node-search-discovery-test"],
  ])("selects the database for local=%s and test=%s", async (local, test, expected) => {
    vi.stubEnv("VITE_USE_LOCAL_RELAY", local)
    vi.stubEnv("VITE_USE_TEST_RELAY", test)
    vi.resetModules()
    try {
      const mode = await import("./db")
      expect(mode.db.name).toBe(expected)
      mode.db.close()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})
