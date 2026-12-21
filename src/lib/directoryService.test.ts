import {finalizeEvent, nip19, type Event} from "nostr-tools"
import {Subject, throwError} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {signedOverlay} from "../test/adverts"
import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState, loadDirectoryState, saveDirectoryState, saveRelaySettings} from "./db"
import {DirectoryService} from "./directoryService"
import {normalizeAnnouncementEvent} from "./normalize"

const first = "wss://relay.one/"
const second = "wss://relay.two/"
const third = "wss://relay.three/"

function overlay(name: string, seed = 1) {
  return signedOverlay(new Uint8Array(32).fill(seed), 10, `${name}.example.org:2121`)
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

  it("expands discovery by default and ignores retired listings", async () => {
    const node = overlay("library")
    const retired = finalizeEvent({
      kind: 37195, created_at: 20, content: "Library",
      tags: [["d", "catalog"], ["npub", nip19.npubEncode(node.pubkey)], ["alias", "Outdated"], ["service", "https", "443"]],
    }, new Uint8Array(32).fill(2))
    const client = fakeRelays([node, retired])
    const service = start(client)
    await waitForBootstrap(service)
    expect(service.getSnapshot().expanded).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.read).toHaveBeenCalledWith("wss://offchain.pub/", expect.anything(), true)
    expect(client.read).toHaveBeenCalledWith("wss://relay.nostr.watch/", expect.anything(), false)
    const filters = client.read.mock.calls.flatMap(([, batch]) => batch).filter(f => f.kinds?.includes(37195))
    expect(new Set(filters.flatMap(f => f["#d"] ?? ["*"]))).toEqual(new Set(["fips-overlay-v1", "fips-services-v1"]))
    client.receive(retired)
    expect(service.search("")).toMatchObject([{kind: "nodes", npub: nip19.npubEncode(node.pubkey)}])
    expect(service.search("Outdated")).toEqual([])
    expect((await loadDirectoryState()).announcements).toMatchObject([{source: "overlay", eventId: node.id}])
  })

  it.each([undefined, false, true])("loads saved relays with expanded discovery set to %s", async (expanded) => {
    await saveRelaySettings([second], expanded)
    const client = fakeRelays()
    const service = start(client)
    await waitForBootstrap(service)
    await vi.advanceTimersByTimeAsync(2000)
    expect(service.getSnapshot()).toMatchObject({relays: [second], expanded: expanded !== false})
    expect(client.read.mock.calls.some(([relay]) => relay === "wss://relay.nostr.watch/")).toBe(expanded !== false)
  })

  it("keeps earlier listings and synchronizes only once per relay after settings change", async () => {
    const previous = fakeRelays([overlay("alpha")])
    const current = fakeRelays([overlay("beta", 2)])
    const service = start(previous, current)
    await waitForBootstrap(service)
    expect(service.search("Beta")).toHaveLength(0)
    await service.updateRelays([second, third, second])
    await waitForBootstrap(service)
    expect(service.getSnapshot().relays).toEqual([second, third])
    expect(service.search("Beta", ["nodes"])).toHaveLength(1)
    expect(service.search("Alpha", ["nodes"])).toHaveLength(1)
    expect((await loadDirectoryState()).relays).toEqual([second, third])
    expect(previous.close).toHaveBeenCalledOnce()
    const requests = current.read.mock.calls.filter(([, filters]) => filters.some((f) => f.kinds?.includes(37195)))
    expect(requests.map(([url]) => url).filter((url) => [first, second, third].includes(url))).toEqual([second, third])
    expect(requests.every(([, , live]) => live)).toBe(true)
  })

  it("cancels unfinished history and ignores events from the previous relay session", async () => {
    const previous = fakeRelays()
    const pending = new Subject<Event | "EOSE">()
    previous.read.mockReturnValue(pending)
    const current = fakeRelays([overlay("beta", 2)])
    const service = start(previous, current)
    await vi.waitFor(() => expect(pending.observed).toBe(true))
    expect(service.getSnapshot().syncing).toBe(true)
    await service.updateRelays([second])
    expect(previous.close).toHaveBeenCalledOnce()
    expect(pending.observed).toBe(false)
    pending.next(overlay("late"))
    await waitForBootstrap(service)
    expect(service.search("Late")).toEqual([])
    expect(service.search("Beta", ["nodes"])).toHaveLength(1)
  })

  it.each([
    ["VITE_USE_LOCAL_RELAY", "ws://127.0.0.1:7777"],
    ["VITE_USE_TEST_RELAY", "wss://temp.iris.to/"],
  ])("restricts all reads in %s, even with expanded settings in storage", async (mode, url) => {
    await saveRelaySettings([second], true)
    vi.stubEnv(mode, "1")
    const client = fakeRelays([overlay("isolated")])
    const service = start(client)
    await waitForBootstrap(service)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(service.getSnapshot().relays).toEqual([url])
    expect(new Set(client.read.mock.calls.map(([relay]) => relay))).toEqual(new Set([url]))
    const filters = client.read.mock.calls.flatMap(([, batch]) => batch)
    expect(filters.map((f) => f.kinds?.[0]).sort()).toEqual([1, 1, 30078, 37195, 37195])
    expect(filters.map((f) => f.search)).toContain(".fips")
    expect(service.search("isolated")).toHaveLength(1)
    await expect(service.updateRelays([third], true)).rejects.toThrow(/override/)
    expect(await loadDirectoryState()).toMatchObject({relays: [second], expanded: true})
  })

  it("does not start a relay session when stopped during cache loading", async () => {
    const client = fakeRelays([overlay("restarted")])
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
    expect(service.search("Restarted", ["nodes"])).toHaveLength(1)
    stopAgain()
    expect(client.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rebuilds searchable nodes from cached overlays when relay sync fails", async () => {
    const cached = normalizeAnnouncementEvent(overlay("cached"))!
    await saveDirectoryState([cached], {lastSyncAt: 123})
    const client = fakeRelays()
    client.read.mockReturnValue(throwError(() => new Error("untrusted relay notice")))
    const service = start(client)
    await waitForBootstrap(service)
    expect(service.getSnapshot()).toMatchObject({error: "No live relay responded. Retrying."})
    expect(service.search("Cached").map((result) => result.kind)).toEqual(["nodes"])
  })

  it("migrates a cached overlay, expires it without relay traffic and retains its revision", async () => {
    const now = Math.floor(Date.now() / 1000)
    vi.setSystemTime(now * 1000)
    const event = signedOverlay(new Uint8Array(32).fill(1), now, "cached.example.org:2121", now + 5)
    const cached = normalizeAnnouncementEvent(event)!
    const old = {...cached, id: cached.targetNpub, expiresAt: undefined}
    await saveDirectoryState([old], {lastSyncAt: 123})
    const service = start(fakeRelays())
    await waitForBootstrap(service)
    expect(service.search("cached", ["nodes"])).toMatchObject([{npub: nip19.npubEncode(event.pubkey)}])
    await vi.advanceTimersByTimeAsync(5300)
    expect(service.search("")).toHaveLength(0)
    expect(await loadDirectoryState()).toMatchObject({
      announcements: [], syncState: {removed: [{id: cached.id, createdAt: now, eventId: event.id}]},
    })
  })
})
