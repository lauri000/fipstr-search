import {finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {signedOverlay, signedServices} from "../test/adverts"
import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState, loadDirectoryState} from "./db"
import {DirectoryService} from "./directoryService"

const now = 1_800_000_000
const directoryRelays = ["wss://directory.example/"]
const publicRelays = [
  "wss://nos.lol/",
  "wss://relay.snort.social/",
  "wss://relay.nostr.net/",
  "wss://nostr.bitcoiner.social/",
  "wss://relay.primal.net/",
]
const exitFilter = {kinds: [30078], "#d": ["fips-exit"]}

function fixtures() {
  const key = generateSecretKey()
  const npub = nip19.npubEncode(getPublicKey(key))
  const overlay = signedOverlay(key, now - 20, "library.example.org:2121")
  const services = signedServices(key, now - 20, [{name: "Library", protocol: "https", port: 8443}])
  function advert(name: string, created_at: number, expiration = now + 60, d = "fips-exit"): Event {
    const signed = finalizeEvent({
      kind: 30078, created_at, content: "",
      tags: [
        ["d", d], ["v", "1"], ["access", "allow-list"], ["name", name], ["about", "Helsinki"],
        ["country", "FI"], ["uplink", "100"], ["expiration", String(expiration)],
      ],
    }, key)
    // Drop nostr-tools' cached verification flag, as a relay round trip would.
    return JSON.parse(JSON.stringify(signed))
  }
  return {overlay, services, npub, advert}
}

async function startDirectory(events: Event[]) {
  const pool = fakeRelays(events)
  const service = new DirectoryService(directoryRelays, () => pool)
  const stop = service.start()
  onTestFinished(stop)
  await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
  const browse = () => service.search("", ["exits"])
  return {service, pool, receive: pool.receive, browse, stop}
}

describe("DirectoryService exit discovery", () => {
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

  it("uses the public exit feed alongside owner services and overlays and keeps local searches off relays", async () => {
    const {advert, overlay, services, npub} = fixtures()
    const valid = advert("North", now - 5)
    const forged = {...advert("Forged", now), sig: "0".repeat(128)}
    const unrelated = advert("Other app", now, now + 60, "other")
    const {pool, service, browse, receive} = await startDirectory([valid, forged, unrelated, overlay, services])

    for (const url of publicRelays) {
      expect(pool.read).toHaveBeenCalledWith(url, expect.arrayContaining([expect.objectContaining(exitFilter)]), true)
    }
    expect(pool.read).toHaveBeenCalledWith(
      directoryRelays[0], expect.arrayContaining([expect.objectContaining({kinds: [37195]})]), true,
    )
    pool.read.mockClear()
    expect(service.getSnapshot().relays).toEqual(directoryRelays)
    expect(service.search(npub)).toHaveLength(3)
    expect(service.search("", []).map((result) => result.kind)).toEqual(["exits", "services", "nodes"])
    expect(service.search(npub, ["services"])).toMatchObject([{kind: "services", title: "Library"}])
    expect(service.search(npub, ["exits", "nodes"]).map((result) => result.kind).sort()).toEqual(["exits", "nodes"])
    expect(service.search("", ["services", "exits"])).toHaveLength(2)
    expect(service.search("").filter((result) => result.url).map((result) => result.kind)).toEqual(["services"])
    expect(service.search(npub, ["nodes"])).toMatchObject([{title: npub, overlayEndpoints: "UDP library.example.org:2121"}])
    expect(service.search("Helsinki", ["exits"])).toMatchObject([{title: "North"}])
    expect(service.search("Library", ["exits"])).toEqual([])
    receive(forged)
    receive(unrelated)
    expect(browse()).toMatchObject([{
      title: "North", kind: "exits", npub, exit: {country: "FI", access: "allow-list", uplinkMbit: 100},
    }])
    const [exit] = browse()
    expect(exit.url).toBeUndefined()
    expect(pool.read).not.toHaveBeenCalled()
  })

  it("replaces live exits, expires them without new traffic and rejects older replays after reload", async () => {
    const {advert} = fixtures()
    const old = advert("Earlier", now - 10)
    const latest = advert("Current", now, now + 5)
    const {browse, receive, stop} = await startDirectory([old])
    receive(latest)
    receive(old)
    await vi.advanceTimersByTimeAsync((now + 5) * 1000 - Date.now() - 1)
    expect(browse()).toMatchObject([{title: "Current"}])
    await vi.advanceTimersByTimeAsync(1)
    expect(browse()).toEqual([])
    receive(old)
    expect(browse()).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect((await loadDirectoryState()).announcements).toEqual([])
    stop()
    const restarted = await startDirectory([old])
    expect(restarted.browse()).toEqual([])
    restarted.receive(advert("Renewed", now + 5))
    expect(restarted.browse()).toMatchObject([{title: "Renewed"}])
  })
})
