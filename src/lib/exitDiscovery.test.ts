import {finalizeEvent, generateSecretKey, getPublicKey, nip19, type Event, type SimplePool} from "nostr-tools"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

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
  const human = finalizeEvent({
    kind: 37195, created_at: now - 20, content: "",
    tags: [["d", "fips-exit"], ["npub", npub], ["alias", "Library"], ["service", "https", "8443"]],
  }, key)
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
  return {human, npub, advert}
}

async function startDirectory(exits: Event[], announcements: Event[] = []) {
  const pool = {
    querySync: vi.fn<SimplePool["querySync"]>(async (_relays, filter) => {
      if (filter.kinds?.includes(30078)) return exits
      if (filter.kinds?.includes(37195)) return announcements
      return []
    }),
    subscribe: vi.fn<SimplePool["subscribe"]>(() => ({close: vi.fn()})),
    destroy: vi.fn(),
    publish: vi.fn(),
  }
  const service = new DirectoryService(directoryRelays, pool)
  const stop = service.start()
  onTestFinished(stop)
  await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
  const receive = pool.subscribe.mock.calls.find(([, filter]) => filter.kinds?.includes(30078))![2].onevent!
  const browse = () => service.search("", undefined, ["exits"])
  return {service, pool, receive, browse, stop}
}

describe("DirectoryService exit discovery", () => {
  beforeEach(async () => {
    await clearDirectoryState()
    vi.stubEnv("VITE_USE_LOCAL_RELAY", "")
    vi.stubEnv("VITE_USE_TEST_RELAY", "")
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"]})
    vi.setSystemTime(now * 1000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it("uses the public exit feed alongside human services and keeps local searches off relays", async () => {
    const {advert, human, npub} = fixtures()
    const valid = advert("North", now - 5)
    const forged = {...advert("Forged", now), sig: "0".repeat(128)}
    const unrelated = advert("Other app", now, now + 60, "other")
    const {pool, service, browse, receive} = await startDirectory([valid, forged, unrelated], [human])

    for (const mock of [pool.querySync, pool.subscribe]) {
      expect(mock).toHaveBeenCalledWith(publicRelays, exitFilter, expect.anything())
      expect(mock).toHaveBeenCalledWith(directoryRelays, {kinds: [37195]}, expect.anything())
      mock.mockClear()
    }
    expect(service.getSnapshot().relays).toEqual(directoryRelays)
    expect(service.search(npub)).toHaveLength(3)
    expect(service.search("", undefined, []).map((result) => result.kind)).toEqual(["exits", "services", "nodes"])
    expect(service.search(npub, undefined, ["services"])).toMatchObject([{kind: "services", title: "Library"}])
    expect(service.search(npub, undefined, ["exits", "nodes"]).map((result) => result.kind).sort()).toEqual(["exits", "nodes"])
    expect(service.search("", undefined, ["services", "exits"])).toHaveLength(2)
    expect(service.search("").filter((result) => result.url).map((result) => result.kind)).toEqual(["services"])
    expect(service.search(npub, undefined, ["nodes"])).toMatchObject([{title: "Library"}])
    expect(service.search("Helsinki", undefined, ["exits"])).toMatchObject([{title: "North"}])
    expect(service.search("Library", undefined, ["exits"])).toEqual([])
    receive(forged)
    receive(unrelated)
    expect(browse()).toMatchObject([{
      title: "North", kind: "exits", npub, canReannounce: false, exit: {country: "FI", access: "allow-list", uplinkMbit: 100},
    }])
    const [exit] = browse()
    expect(exit.url).toBeUndefined()
    const signEvent = vi.fn()
    await expect(service.reannounce(exit.id, {method: "nip07", npub, pubkey: valid.pubkey, signEvent})).rejects.toThrow()
    expect(signEvent).not.toHaveBeenCalled()
    expect(pool.publish).not.toHaveBeenCalled()
    expect(pool.querySync).not.toHaveBeenCalled()
    expect(pool.subscribe).not.toHaveBeenCalled()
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
    await vi.advanceTimersByTimeAsync(200)
    expect((await loadDirectoryState()).announcements).toEqual([])
    stop()
    const restarted = await startDirectory([old])
    expect(restarted.browse()).toEqual([])
    restarted.receive(advert("Renewed", now + 5))
    expect(restarted.browse()).toMatchObject([{title: "Renewed"}])
    expect(restarted.pool.publish).not.toHaveBeenCalled()
  })
})
