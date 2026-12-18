import {finalizeEvent, getPublicKey, nip19, type Event} from "nostr-tools"
import {Subject, throwError} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState, loadDirectoryState, loadRelaySettings, saveDirectoryState, saveRelaySettings} from "./db"
import {DirectoryService} from "./directoryService"
import {normalizeAnnouncementEvent} from "./normalize"
import type {PublishSigner} from "./types"

const first = "wss://relay.one/"
const second = "wss://relay.two/"
const third = "wss://relay.three/"

function announcement(alias: string, seed = 1) {
  const key = new Uint8Array(32).fill(seed)
  return finalizeEvent({
    kind: 37195, created_at: 10, content: "Library",
    tags: [
      ["d", "web-10-node-j"], ["npub", nip19.npubEncode(getPublicKey(key))], ["alias", alias],
      ["service", "ubrrr", "80"], ["transport", "udp", "172.20.0.19", "2121"],
    ],
  }, key)
}

const signingKey = new Uint8Array(32).fill(3)
const signer: PublishSigner = {
  method: "nip07",
  pubkey: getPublicKey(signingKey),
  npub: nip19.npubEncode(getPublicKey(signingKey)),
  signEvent: async (event) => finalizeEvent(event, signingKey),
}

function start(...clients: ReturnType<typeof fakeRelays>[]) {
  const service = new DirectoryService([first], () => clients.shift()!)
  onTestFinished(service.start())
  return service
}

async function waitForBootstrap(service: DirectoryService) {
  await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
}

describe("DirectoryService", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  beforeEach(async () => {
    await clearDirectoryState()
    vi.stubEnv("VITE_USE_LOCAL_RELAY", "")
    vi.stubEnv("VITE_USE_TEST_RELAY", "")
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]})
  })

  it("re-announces only to the configured relays and counts each signer once", async () => {
    const base = announcement("Ubrrr")
    const target = nip19.npubEncode(base.pubkey)
    const client = fakeRelays([base])
    await saveRelaySettings([first], true)
    const service = start(client)
    await waitForBootstrap(service)
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.read).toHaveBeenCalledWith("wss://offchain.pub/", expect.anything(), true)
    expect(client.read).toHaveBeenCalledWith("wss://relay.nostr.watch/", expect.anything(), false)
    await service.reannounce(target, signer)
    await service.reannounce(target, signer)

    const results = service.search("ubrrr", signer.pubkey)
    expect(results).toHaveLength(2)
    expect(results.every((result) => result.announcedByViewer)).toBe(true)
    expect(results[0].announcementCount).toBe(2)
    expect(client.publish).toHaveBeenCalledTimes(2)
    for (const [relays, event] of client.publish.mock.calls) {
      expect(relays).toEqual([first])
      expect(event).toMatchObject({tags: base.tags, content: base.content, pubkey: signer.pubkey})
      expect(event.tags).not.toBe(base.tags)
    }
  })

  it("cancels a pending signature when the publishing destinations change", async () => {
    const base = announcement("Ubrrr")
    const previous = fakeRelays([base])
    const current = fakeRelays()
    const service = start(previous, current)
    await waitForBootstrap(service)
    await expect(service.reannounce(nip19.npubEncode(base.pubkey), {
      ...signer,
      signEvent: async (event) => {
        await service.updateRelays([second])
        return signer.signEvent(event)
      },
    })).rejects.toThrow(/changed/)
    expect(previous.publish).not.toHaveBeenCalled()
    expect(current.publish).not.toHaveBeenCalled()
  })

  it("rejects a valid signature over different announcement data", async () => {
    const base = announcement("Ubrrr")
    const client = fakeRelays([base])
    const service = start(client)
    await waitForBootstrap(service)
    await expect(service.reannounce(nip19.npubEncode(base.pubkey), {
      ...signer,
      signEvent: (event) => signer.signEvent({...event, content: "Unexpected replacement"}),
    })).rejects.toThrow(/invalid announcement/)
    expect(client.publish).not.toHaveBeenCalled()
  })

  it("keeps earlier listings and synchronizes only once per relay after settings change", async () => {
    const previous = fakeRelays([announcement("Alpha Relay")])
    const current = fakeRelays([announcement("Beta Relay", 2)])
    const service = start(previous, current)
    await waitForBootstrap(service)
    expect(service.search("Beta")).toHaveLength(0)
    await service.updateRelays([second, third, second])
    await waitForBootstrap(service)
    expect(service.getSnapshot().relays).toEqual([second, third])
    expect(service.search("Beta", undefined, ["nodes"])).toHaveLength(1)
    expect(service.search("Alpha", undefined, ["nodes"])).toHaveLength(1)
    expect(await loadRelaySettings()).toEqual([second, third])
    expect(previous.close).toHaveBeenCalledOnce()
    const requests = current.read.mock.calls.filter(([, filters]) => filters.some((f) => f.kinds?.includes(37195)))
    expect(requests.map(([url]) => url).filter((url) => [first, second, third].includes(url))).toEqual([second, third])
    expect(requests.every(([, , live]) => live)).toBe(true)
  })

  it("cancels unfinished history and ignores events from the previous relay session", async () => {
    const previous = fakeRelays()
    const pending = new Subject<Event | "EOSE">()
    previous.read.mockReturnValue(pending)
    const current = fakeRelays([announcement("Beta Relay", 2)])
    const service = start(previous, current)
    await vi.waitFor(() => expect(pending.observed).toBe(true))
    expect(service.getSnapshot().syncing).toBe(true)
    await service.updateRelays([second])
    expect(previous.close).toHaveBeenCalledOnce()
    expect(pending.observed).toBe(false)
    pending.next(announcement("Late"))
    await waitForBootstrap(service)
    expect(service.search("Late")).toEqual([])
    expect(service.search("Beta", undefined, ["nodes"])).toHaveLength(1)
  })

  it.each([
    ["VITE_USE_LOCAL_RELAY", "ws://127.0.0.1:7777"],
    ["VITE_USE_TEST_RELAY", "wss://temp.iris.to/"],
  ])("restricts all reads and publication in %s, even with expanded settings in storage", async (mode, url) => {
    await saveRelaySettings([second], true)
    vi.stubEnv(mode, "1")
    const base = announcement("Isolated")
    const client = fakeRelays([base])
    const service = start(client)
    await waitForBootstrap(service)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(service.getSnapshot().relays).toEqual([url])
    expect(new Set(client.read.mock.calls.map(([relay]) => relay))).toEqual(new Set([url]))
    const filters = client.read.mock.calls.flatMap(([, batch]) => batch)
    expect(filters.map((f) => f.kinds?.[0]).sort()).toEqual([1, 1, 30078, 37195])
    expect(filters.map((f) => f.search)).toContain(".fips")
    await service.reannounce(nip19.npubEncode(base.pubkey), signer)
    expect(client.publish).toHaveBeenCalledWith([url], expect.anything())
    await expect(service.updateRelays([third], true)).rejects.toThrow(/override/)
    expect(await loadDirectoryState()).toMatchObject({relays: [second], expanded: true})
  })

  it("does not start a relay session when stopped during cache loading", async () => {
    const client = fakeRelays([announcement("Restarted")])
    const factory = vi.fn(() => client)
    const service = new DirectoryService([first], factory)
    const stop = service.start()
    stop()
    // A later transaction completes after the outstanding cache read.
    await clearDirectoryState()
    expect(factory).not.toHaveBeenCalled()
    const stopAgain = service.start()
    await waitForBootstrap(service)
    expect(factory).toHaveBeenCalledOnce()
    expect(service.search("Restarted", undefined, ["nodes"])).toHaveLength(1)
    stopAgain()
    expect(client.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rebuilds searchable nodes from cached announcements when relay sync fails", async () => {
    const cached = normalizeAnnouncementEvent(announcement("Cached Relay"))!
    await saveDirectoryState([cached], {lastSyncAt: 123})
    const client = fakeRelays()
    client.read.mockReturnValue(throwError(() => new Error("untrusted relay notice")))
    const service = start(client)
    await waitForBootstrap(service)
    expect(service.getSnapshot()).toMatchObject({error: "No live relay responded. Retrying."})
    expect(service.search("Cached Relay").map((result) => result.kind)).toEqual(["services", "nodes"])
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
    vi.setSystemTime(now * 1000)
    const service = start(fakeRelays())
    await waitForBootstrap(service)
    expect(service.search("ssh")[0]?.npub).toBe(npub)
    expect(service.search("ssh")[0]?.url).toBeUndefined()
    expect(service.search("ssh", undefined, ["nodes"])).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5300)
    expect(service.search("ssh")).toHaveLength(0)
    expect(service.search("", undefined, ["nodes"])).toHaveLength(0)
    expect((await loadDirectoryState()).announcements).toHaveLength(0)
  })
})
