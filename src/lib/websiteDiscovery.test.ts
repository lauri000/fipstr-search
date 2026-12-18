import {finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState, loadDirectoryState} from "./db"
import {DirectoryService} from "./directoryService"

const directoryRelays = ["wss://directory.example/"]
const now = 1_800_000_000

function startDirectory(search: Event[], tagged: Event[], listings: Event[] = []) {
  const pool = fakeRelays([...tagged, ...listings], search)
  const service = new DirectoryService(directoryRelays, () => pool)
  const stop = service.start()
  return {service, pool, stop}
}

describe("public website discovery", () => {
  beforeEach(async () => {
    await clearDirectoryState()
    vi.stubEnv("VITE_USE_LOCAL_RELAY", "")
    vi.stubEnv("VITE_USE_TEST_RELAY", "")
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]})
    vi.setSystemTime(now * 1000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it("uses a fixed NIP-50 search and live tagged notes while user searches stay local", async () => {
    const author = generateSecretKey()
    const host = `${nip19.npubEncode(getPublicKey(author))}.fips`
    const found = finalizeEvent({kind: 1, created_at: now - 1, tags: [], content: `https://${host}/manual`}, author)
    const live = finalizeEvent({kind: 1, created_at: now, tags: [["t", "fips"]], content: `wss://${host}:9443/feed`}, author)
    const {service, pool, stop} = startDirectory([found], [])

    try {
      await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
      for (const url of ["wss://search.nos.today/", "wss://relay.ditto.pub/"]) {
        expect(pool.read).toHaveBeenCalledWith(url, [{kinds: [1], search: ".fips", limit: 500}], false)
      }
      const tagged = {kinds: [1], "#t": ["fips"], limit: 500}
      expect(pool.read).toHaveBeenCalledWith(directoryRelays[0], expect.arrayContaining([tagged]), true)
      expect(pool.read.mock.calls.some(([, filters, live]) => live && filters.some((f) => f.search))).toBe(false)
      const onPost = pool.receive
      const queryCount = pool.read.mock.calls.length
      expect(service.search("manual")[0]).toMatchObject({url: found.content, canReannounce: false})
      // A relay may return unrelated notes or tampered copies. Neither is evidence.
      onPost(finalizeEvent({kind: 1, created_at: now, tags: [], content: live.content}, author))
      onPost({...structuredClone(live), sig: "0".repeat(128)})
      expect(service.search("feed")).toHaveLength(0)
      onPost(live)
      expect(service.search("feed")[0]).toMatchObject({url: live.content, canReannounce: false})
      expect(service.search("manual", undefined, ["nodes"])).toHaveLength(0)
      service.search("private local query")
      expect(pool.read).toHaveBeenCalledTimes(queryCount)
      expect(pool.publish).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it("merges a directory listing and multiple notes, then removes only the expired owner source", async () => {
    const owner = generateSecretKey()
    const visitor = generateSecretKey()
    const npub = nip19.npubEncode(getPublicKey(owner))
    const url = `https://${npub}.fips/library`
    const listing = finalizeEvent({
      kind: 37195, created_at: now - 10, content: "",
      tags: [["d", "library"], ["npub", npub], ["alias", "Library"], ["service", "https", "443", "/library"]],
    }, generateSecretKey())
    const original = finalizeEvent({
      kind: 1, created_at: now, tags: [["expiration", String(now + 5)]], content: `${url} ${url}`,
    }, owner)
    const mentions = [1, 2].map((age) => finalizeEvent({
      kind: 1, created_at: now - age, tags: [["t", "fips"]], content: `A good read at ${url}`,
    }, visitor))
    const {service, pool, stop} = startDirectory([original, mentions[0]], mentions, [listing])

    try {
      await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
      const results = service.search("library", mentions[0].pubkey, ["services"])
      expect(results).toHaveLength(1)
      const sources = [original, ...mentions].map((event) => ({
        eventId: event.id, authorPubkey: event.pubkey, createdAt: event.created_at, owner: event === original,
      }))
      expect(results[0]).toMatchObject({
        kind: "services", title: "Library", url: `https://${npub}.fips:443/library`, postSources: sources,
        announcementCount: 1, announcedByViewer: false, canReannounce: true,
        badges: expect.arrayContaining(["announcement", "owner-signed post", "community mention"]),
      })

      await vi.advanceTimersByTimeAsync(5_300)
      const [remaining] = service.search("library", undefined, ["services"])
      expect(remaining.postSources).toEqual(sources.slice(1))
      expect(remaining.badges).not.toContain("owner-signed post")
      expect(remaining.badges).toContain("community mention")
      expect(remaining.announcementCount).toBe(1)
      const cached = (await loadDirectoryState()).announcements.filter((item) => item.source === "post")
      expect(cached.map((item) => item.eventId).sort()).toEqual(mentions.map((event) => event.id).sort())
      expect(cached.every((item) => item.content === "")).toBe(true)
      expect(pool.publish).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })
})
