import Dexie from "dexie"
import {beforeEach, describe, expect, it, vi} from "vitest"

import {clearDirectoryState, db, loadDirectoryState, saveDirectoryState, saveRelaySettings, RELAYS_META_KEY, SYNC_STATE_META_KEY} from "./db"
import type {AnnouncementRecord, SyncState} from "./types"

function announcement(overrides: Partial<AnnouncementRecord> = {}): AnnouncementRecord {
  const authorPubkey = overrides.authorPubkey ?? "a".repeat(64)
  const targetNpub = overrides.targetNpub ?? "npub1cachedrelay000000000000000000000000000000000000000000000"

  return {
    id: overrides.id ?? `${authorPubkey}:${targetNpub}`,
    source: overrides.source ?? "announcement",
    authorPubkey,
    authorNpub: overrides.authorNpub ?? "npub1announcer0000000000000000000000000000000000000000000000000",
    targetNpub,
    eventId: overrides.eventId ?? "1".repeat(64),
    createdAt: overrides.createdAt ?? 10,
    discriminator: overrides.discriminator ?? "node-a",
    alias: overrides.alias ?? "Cached Relay",
    content: overrides.content ?? "",
    summary: overrides.summary ?? "Services: http:80",
    transports: overrides.transports ?? [],
    services: overrides.services ?? [{name: "http", port: "80"}],
    tags:
      overrides.tags ??
      [
        ["d", "node-a"],
        ["npub", targetNpub],
        ["alias", "Cached Relay"],
        ["service", "http", "80"],
      ],
  }
}

describe("directory persistence", () => {
  beforeEach(async () => {
    await clearDirectoryState()
  })

  it("persists only announcements and sync metadata as authoritative directory state", async () => {
    const syncState: SyncState = {lastSyncAt: 123}

    await saveDirectoryState([announcement()], syncState)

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
    const removed = [{id: "gone", eventId: "2".repeat(64), createdAt: 12}]
    const relays = ["wss://example.test/"]
    await old.table("announcements").put(announcement())
    await old.table("meta").bulkPut([
      {key: SYNC_STATE_META_KEY, value: {lastSyncAt: 123, removed}},
      {key: RELAYS_META_KEY, value: relays},
      {key: "search-index", value: {}},
    ])
    old.close()
    await db.open()

    expect(await loadDirectoryState()).toMatchObject({
      announcements: [announcement()], syncState: {lastSyncAt: 123, removed}, relays,
    })
    expect(await db.revisions.toArray()).toEqual(removed)
    expect((await db.meta.get(SYNC_STATE_META_KEY))?.value).toEqual({lastSyncAt: 123})
    expect(await db.meta.get("search-index")).toBeUndefined()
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
