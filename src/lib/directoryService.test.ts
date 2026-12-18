import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event} from "nostr-tools"

import {clearDirectoryState, loadDirectoryState, loadRelaySettings, saveDirectoryState} from "./db"
import {DirectoryService} from "./directoryService"
import {normalizeAnnouncementEvent} from "./normalize"
import type {PublishSigner} from "./types"

function flush() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function waitForBootstrap(service: DirectoryService) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await flush()

    if (!service.getSnapshot().syncing) {
      return
    }
  }

  throw new Error("Directory service did not finish bootstrapping")
}

describe("DirectoryService", () => {
  afterEach(() => { vi.useRealTimers() })

  beforeEach(async () => {
    await clearDirectoryState()
  })

  it("publishes a cloned re-announcement and updates grouped score without double-counting the same announcer", async () => {
    const targetSecretKey = generateSecretKey()
    const targetPubkey = getPublicKey(targetSecretKey)
    const targetNpub = nip19.npubEncode(targetPubkey)
    const baseEvent = finalizeEvent(
      {
        kind: 37195,
        created_at: 10,
        tags: [
          ["d", "web-10-node-j"],
          ["npub", targetNpub],
          ["alias", "Ubrrr"],
          ["service", "ubrrr", "80"],
          ["transport", "udp", "172.20.0.19", "2121"],
        ],
        content: "",
      },
      targetSecretKey,
    )

    let lastPublishedEvent: Event | undefined
    const fakePool = {
      destroy: vi.fn(),
      publish: vi.fn((_relays: string[], event: Event) => {
        lastPublishedEvent = event
        return [Promise.resolve("")]
      }),
      querySync: vi.fn(async () => [baseEvent]),
      subscribe: vi.fn(() => ({
        close: () => undefined,
      })),
    }

    const service = new DirectoryService(["ws://relay.example"], fakePool as never)
    const stop = service.start()
    await waitForBootstrap(service)

    const announcerSecretKey = generateSecretKey()
    const announcerPubkey = getPublicKey(announcerSecretKey)
    const signer: PublishSigner = {
      method: "nip07",
      pubkey: announcerPubkey,
      npub: nip19.npubEncode(announcerPubkey),
      signEvent: async (event) => finalizeEvent(event, announcerSecretKey),
    }

    await service.reannounce(targetNpub, signer)
    await service.reannounce(targetNpub, signer)

    const results = service.search("ubrrr", announcerPubkey)
    expect(results).toHaveLength(2)
    expect(results.every((result) => result.announcedByViewer)).toBe(true)
    const [result] = results

    expect(lastPublishedEvent?.tags).toEqual(baseEvent.tags)
    expect(lastPublishedEvent?.content).toBe(baseEvent.content)
    expect(result?.announcementCount).toBe(2)
    expect(result?.announcedByViewer).toBe(true)
    expect(fakePool.publish).toHaveBeenCalledTimes(2)

    stop()
  })

  it("persists updated relay settings and resyncs against the new relay set", async () => {
    const firstEvent = finalizeEvent(
      {
        kind: 37195,
        created_at: 10,
        tags: [
          ["d", "web-10-node-a"],
          ["npub", nip19.npubEncode(getPublicKey(generateSecretKey()))],
          ["alias", "Alpha Relay"],
        ],
        content: "",
      },
      generateSecretKey(),
    )

    const secondEvent = finalizeEvent(
      {
        kind: 37195,
        created_at: 11,
        tags: [
          ["d", "web-10-node-b"],
          ["npub", nip19.npubEncode(getPublicKey(generateSecretKey()))],
          ["alias", "Beta Relay"],
        ],
        content: "",
      },
      generateSecretKey(),
    )

    const fakePool = {
      destroy: vi.fn(),
      publish: vi.fn(() => [Promise.resolve("")]),
      querySync: vi.fn(async (relays: string[], filter: {kinds: number[]}) => {
        if (!filter.kinds.includes(37195)) return []
        return relays[0] === "wss://relay.one/" ? [firstEvent] : [secondEvent]
      }),
      subscribe: vi.fn(() => ({
        close: () => undefined,
      })),
    }

    const service = new DirectoryService(["wss://relay.one/"], fakePool as never)
    const stop = service.start()
    await waitForBootstrap(service)

    await service.updateRelays(["wss://relay.two/", "wss://relay.three/"])
    await flush()

    expect(service.getSnapshot().relays).toEqual(["wss://relay.two/", "wss://relay.three/"])
    expect(service.search("Beta", undefined, ["nodes"])).toHaveLength(1)
    expect(service.search("Alpha", undefined, ["nodes"])).toHaveLength(1)
    expect(await loadRelaySettings()).toEqual(["wss://relay.two/", "wss://relay.three/"])
    expect(fakePool.querySync.mock.calls.filter(([, filter]) => filter.kinds.includes(37195)).map(([relays]) => relays))
      .toEqual([["wss://relay.one/"], ["wss://relay.two/", "wss://relay.three/"]])
    expect(fakePool.subscribe).toHaveBeenCalledWith(
      ["wss://relay.two/", "wss://relay.three/"],
      expect.any(Object),
      expect.objectContaining({label: "fips-discovery"}),
    )

    stop()
  })

  it("rebuilds searchable nodes from cached announcements when relay sync fails", async () => {
    const targetSecretKey = generateSecretKey()
    const targetPubkey = getPublicKey(targetSecretKey)
    const targetNpub = nip19.npubEncode(targetPubkey)
    const cachedEvent = finalizeEvent(
      {
        kind: 37195,
        created_at: 10,
        tags: [
          ["d", "cached-node"],
          ["npub", targetNpub],
          ["alias", "Cached Relay"],
          ["service", "http", "80"],
        ],
        content: "",
      },
      targetSecretKey,
    )
    const cachedAnnouncement = normalizeAnnouncementEvent(cachedEvent)

    expect(cachedAnnouncement).not.toBeNull()
    await saveDirectoryState([cachedAnnouncement!], {lastSyncAt: 123})

    const fakePool = {
      destroy: vi.fn(),
      publish: vi.fn(() => [Promise.resolve("")]),
      querySync: vi.fn(async () => {
        throw new Error("relay unavailable")
      }),
      subscribe: vi.fn(() => ({
        close: () => undefined,
      })),
    }

    const service = new DirectoryService(["wss://relay.one/"], fakePool as never)
    const stop = service.start()
    await waitForBootstrap(service)

    expect(service.getSnapshot()).toEqual(
      expect.objectContaining({
        nodesCount: 1,
        error: "relay unavailable",
      }),
    )
    expect(service.search("Cached Relay").map((result) => result.kind)).toEqual(["services", "nodes"])
    expect(fakePool.subscribe).not.toHaveBeenCalled()

    stop()
  })

  it("migrates a cached legacy record and expires it without relay traffic", async () => {
    const now = Math.floor(Date.now() / 1000)
    const npub = nip19.npubEncode("b".repeat(64))
    const record = normalizeAnnouncementEvent({
      kind: 37195, id: "2".repeat(64), pubkey: "a".repeat(64), sig: "", content: "", created_at: now,
      tags: [["d", "legacy"], ["npub", npub], ["service", "ssh", "22"], ["expiration", String(now + 5)]],
    })!
    const cached = {...record, id: "legacy-key", expiresAt: undefined, url: `http://${npub}.fips/`}
    await saveDirectoryState([cached], {lastSyncAt: 123})

    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"]})
    vi.setSystemTime(now * 1000)
    const pool = {
      destroy: vi.fn(), querySync: vi.fn(async () => []), subscribe: vi.fn(() => ({close: vi.fn()})),
    }
    const service = new DirectoryService(["wss://relay.one/"], pool as never)
    const stop = service.start()
    await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
    expect(service.search("ssh")[0]?.npub).toBe(npub)
    expect(service.search("ssh")[0]?.url).toBeUndefined()
    expect(service.search("ssh", undefined, ["nodes"])).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5300)
    expect(service.search("ssh")).toHaveLength(0)
    expect(service.getSnapshot().nodesCount).toBe(0)
    expect((await loadDirectoryState()).announcements).toHaveLength(0)
    stop()
  })
})
