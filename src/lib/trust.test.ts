import {finalizeEvent, getPublicKey, nip19, type Event} from "nostr-tools"
import {of, Subject, throwError} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {signedOverlay, signedServices} from "../test/adverts"
import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState} from "./db"
import {DirectoryService} from "./directoryService"

const now = 1_800_000_000
const house = "be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a"
const relay = "wss://scores.brainstorm.world/"
const seed = (n: number) => new Uint8Array(32).fill(n)
const author = getPublicKey(seed(1))
const host = nip19.npubEncode(getPublicKey(seed(2)))
const signer = getPublicKey(seed(3))
const viewer = getPublicKey(seed(4))

function mention(path: string, key: number, time = now) {
  return finalizeEvent({kind: 1, created_at: time, content: `https://${host}.fips/${path}`, tags: [["t", "fips"]]}, seed(key))
}

function booksRank(directory: DirectoryService) {
  return directory.search("books")[0].postSources?.[0].authorRank
}

function score(rank: string, key = 3, subject = author, time = now, tags: string[][] = []) {
  return finalizeEvent({kind: 30382, content: "", created_at: time, tags: [["d", subject], ["rank", rank], ...tags]}, seed(key))
}

function setup(events: Event[] = []) {
  const pool = fakeRelays([mention("books", 1), ...events])
  const read = pool.read.getMockImplementation()!
  const mock = {
    pool,
    active: signer,
    failure: false,
    pending: undefined as Subject<Event | "EOSE"> | undefined,
  }
  pool.read.mockImplementation((url, filters, live) => {
    const [f] = filters
    if (f.kinds?.[0] === 10040 && f.authors?.[0] === house) {
      // Simulate the already verified public provider list at the RelayClient boundary.
      return of({kind: 10040, pubkey: house, created_at: now, tags: [["30382:rank", mock.active, relay]],
        id: "f".repeat(64), sig: "", content: ""}, "EOSE" as const)
    }
    if (f.kinds?.[0] === 30382) {
      if (mock.failure) return throwError(() => new Error("Offline"))
      if (mock.pending) return mock.pending
    }
    return read(url, filters, live)
  })
  const directory = new DirectoryService(["wss://directory.example/"], () => pool)
  const stop = directory.start()
  onTestFinished(stop)
  return {directory, mock, stop, batches: () => pool.read.mock.calls.filter(([, [f]]) => f.kinds?.[0] === 30382)}
}

async function settle(directory: DirectoryService, state = "ready") {
  await vi.waitFor(() => expect(directory.getSnapshot().hydrated).toBe(true))
  await vi.advanceTimersByTimeAsync(600)
  await vi.waitFor(() => expect(directory.getSnapshot().trust?.state).toBe(state))
}

describe("Web of Trust", () => {
  beforeEach(async () => {
    await clearDirectoryState()
    const settings = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settings.get(key) ?? null,
      setItem: (key: string, value: string) => settings.set(key, value),
    })
    vi.stubEnv("VITE_USE_TEST_RELAY", "")
    vi.stubEnv("VITE_USE_LOCAL_RELAY", "")
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]})
    vi.setSystemTime(now * 1000)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it("requests only contributor keys, caches ranks and ignores a different score signer", async () => {
    const post = mention("news", 8)
    const {directory, mock, batches} = setup([post, score("71"), score("100", 6), score("0", 3, post.pubkey)])
    await settle(directory)
    expect(directory.getSnapshot().trust).toMatchObject({source: "shared", ranked: 2, total: 2})
    expect(batches()).toEqual([[relay, [{kinds: [30382], authors: [signer],
      "#d": expect.arrayContaining([author, post.pubkey]), limit: 2}], false]])
    expect(booksRank(directory)).toBe(71)
    expect(directory.search("news")[0].postSources?.[0].authorRank).toBe(0)
    const calls = mock.pool.read.mock.calls.length
    directory.search("private text")
    expect(mock.pool.read).toHaveBeenCalledTimes(calls)
    directory.setTrust(false)
    expect(booksRank(directory)).toBeUndefined()
    directory.setTrust(true)
    await settle(directory)
    expect(batches()).toHaveLength(1)
    expect(booksRank(directory)).toBe(71)
    directory.setTrust(false)
    mock.active = getPublicKey(seed(6))
    directory.setTrust(true)
    await settle(directory)
    expect(booksRank(directory)).toBe(100)
  })

  it("switches to a public personal provider and cancels its pending read on returning to shared ranks", async () => {
    const preference = finalizeEvent({kind: 10040, created_at: now, content: "",
      tags: [["30382:rank", signer, "ws://localhost"], ["30382:rank", getPublicKey(seed(6)), "wss://personal.testnet.org"]]}, seed(4))
    const {directory, mock, batches} = setup([preference, score("21"), score("83", 6)])
    await settle(directory)
    directory.setTrust(true, viewer)
    expect(booksRank(directory)).toBeUndefined()
    await settle(directory)
    expect(directory.getSnapshot().trust).toMatchObject({source: "personal", viewer})
    expect(booksRank(directory)).toBe(83)
    expect(batches().at(-1)?.[0]).toBe("wss://personal.testnet.org/")
    mock.pending = new Subject()
    mock.pool.receive(mention("new", 9))
    await vi.advanceTimersByTimeAsync(5500)
    await vi.waitFor(() => expect(mock.pending?.observed).toBe(true))
    directory.setTrust(true)
    expect(booksRank(directory)).toBeUndefined()
    expect(mock.pending.observed).toBe(false)
    mock.pending = undefined
    await settle(directory)
    expect(booksRank(directory)).toBe(21)
    expect(directory.getSnapshot().trust).toMatchObject({source: "shared", total: 2, ranked: 1})
  })

  it("uses the shared view when the viewer has no public preference", async () => {
    const {directory} = setup([score("52")])
    directory.setTrust(true, viewer)
    await settle(directory)
    expect(directory.getSnapshot().trust).toMatchObject({source: "shared", viewer})
    expect(booksRank(directory)).toBe(52)
  })

  it("applies the threshold locally and persists the off switch without the viewer key", async () => {
    const {directory, mock} = setup([score("5")])
    await settle(directory)
    expect(directory.getSnapshot().trust?.minimum).toBe(10)
    mock.pool.read.mockClear()
    directory.setTrust(true, undefined, 5)
    expect(directory.getSnapshot().trust).toMatchObject({state: "ready", minimum: 5})
    expect(booksRank(directory)).toBe(5)
    directory.setTrust(true, undefined, 101)
    expect(directory.getSnapshot().trust?.minimum).toBe(5)
    directory.setTrust(false, viewer)
    const second = new DirectoryService()
    expect(second.getSnapshot().trust).toMatchObject({state: "off", minimum: 5, viewer: undefined})
    expect(localStorage.getItem("fipstr-wot-v1")).not.toContain(viewer)
    await vi.advanceTimersByTimeAsync(6000)
    // Expanded discovery continues independently of the provider and rank lookups.
    const kinds = mock.pool.read.mock.calls.flatMap(([, filters]) => filters.flatMap(f => f.kinds ?? []))
    expect(kinds).not.toContain(10040)
    expect(kinds).not.toContain(30382)
  })

  it("limits each score request to 64 distinct post authors and excludes advert signers", async () => {
    const posts = Array.from({length: 64}, (_, i) => mention("news", i + 10))
    const node = signedOverlay(seed(74), now, "node.example.org:2121")
    const owner = signedServices(seed(2), now, [{name: "Books", protocol: "https", port: 443, path: "/books"}])
    const {directory, batches} = setup([...posts, node, owner])
    await settle(directory)
    const requested = batches().map(([, [filter]]) => filter["#d"]!)
    expect(requested.map(keys => keys.length)).toEqual([64, 1])
    expect(new Set(requested.flat())).toEqual(new Set([author, ...posts.map(post => post.pubkey)]))
    expect(directory.getSnapshot().trust).toMatchObject({total: 65, ranked: 0})
    expect(directory.search("", ["services"])).toHaveLength(2)
    expect(directory.search("books")[0].ownerService?.signer).toBe(owner.pubkey)
    expect(directory.search("", ["nodes"])).toHaveLength(1)
  })

  it("preserves search order and distinguishes an unranked author from a low score", async () => {
    const second = mention("books", 8, now - 1)
    const {directory} = setup([second, mention("news", 8), score("5")])
    await settle(directory)
    const sources = directory.search("books")[0].postSources
    expect(sources).toMatchObject([{authorPubkey: author, authorRank: 5}, {authorPubkey: second.pubkey}])
    expect(sources?.[1]).not.toHaveProperty("authorRank")
    const withScores = directory.search("").map(result => result.id)
    directory.setTrust(false)
    expect(directory.search("").map(result => result.id)).toEqual(withScores)
    expect(booksRank(directory)).toBeUndefined()
  })

  it("rechecks missing scores after 15 minutes and positive scores after six hours", async () => {
    const {directory, mock, batches} = setup()
    await settle(directory)
    expect(directory.getSnapshot().trust?.ranked).toBe(0)
    const read = mock.pool.read.getMockImplementation()!
    mock.pool.read.mockImplementation((url, filters, live) =>
      filters[0].kinds?.[0] === 30382 ? of(score("7"), "EOSE" as const) : read(url, filters, live))
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    expect(batches()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(65_000)
    await vi.waitFor(() => expect(directory.getSnapshot().trust?.ranked).toBe(1))
    expect(batches()).toHaveLength(2)
    // Simulate reopening later, with an existing IndexedDB cache.
    directory.setTrust(false)
    vi.setSystemTime(Date.now() + 5 * 3600_000)
    directory.setTrust(true)
    await settle(directory)
    expect(batches()).toHaveLength(2)
    directory.setTrust(false)
    vi.setSystemTime(Date.now() + 3601_000)
    directory.setTrust(true)
    await settle(directory)
    expect(batches()).toHaveLength(3)
  })

  it.each(["101", "-1", "2.5", "00", "1e2"])("rejects malformed replacement rank %s without reviving old scores", async (rank) => {
    const {directory} = setup([score("83", 3, author, now - 1), score(rank)])
    await settle(directory)
    expect(directory.getSnapshot().trust?.ranked).toBe(0)
    expect(booksRank(directory)).toBeUndefined()
  })

  it("expires a score before refresh and cancels the subscription when disabled", async () => {
    const {directory, mock} = setup([score("90", 3, author, now, [["expiration", String(now + 2)]])])
    await settle(directory)
    expect(booksRank(directory)).toBe(90)
    mock.pending = new Subject()
    await vi.advanceTimersByTimeAsync(2100)
    expect(booksRank(directory)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(mock.pending?.observed).toBe(true))
    directory.setTrust(false)
    expect(mock.pending.observed).toBe(false)
    expect(directory.getSnapshot().trust?.state).toBe("off")
  })

  it("retains normal search and retries after a failed batch", async () => {
    const {directory, mock} = setup([score("66")])
    mock.failure = true
    await settle(directory, "unavailable")
    expect(booksRank(directory)).toBeUndefined()
    mock.failure = false
    await vi.advanceTimersByTimeAsync(66_000)
    await vi.waitFor(() => expect(booksRank(directory)).toBe(66))
  })

  it("clears ranks and stops new lookups after shutdown", async () => {
    const {directory, mock, stop} = setup([score("25")])
    await settle(directory)
    expect(booksRank(directory)).toBe(25)
    stop()
    expect(booksRank(directory)).toBeUndefined()
    expect(mock.pool.close).toHaveBeenCalledOnce()
    const reads = mock.pool.read.mock.calls.length
    directory.setTrust(true, viewer)
    await vi.advanceTimersByTimeAsync(6000)
    expect(mock.pool.read).toHaveBeenCalledTimes(reads)
  })

  it("discards a partial response and cancels an outstanding score read on relay changes", async () => {
    const {directory, mock} = setup()
    const pending = mock.pending = new Subject<Event | "EOSE">()
    await vi.waitFor(() => expect(directory.getSnapshot().hydrated).toBe(true))
    await vi.advanceTimersByTimeAsync(600)
    await vi.waitFor(() => expect(pending.observed).toBe(true))
    pending.next(score("1"))
    pending.complete()
    expect(directory.getSnapshot().trust?.state).toBe("unavailable")
    expect(booksRank(directory)).toBeUndefined()
    mock.pending = new Subject()
    await vi.advanceTimersByTimeAsync(66_000)
    await vi.waitFor(() => expect(mock.pending?.observed).toBe(true))
    await directory.updateRelays(["wss://another.example/"])
    expect(mock.pending.observed).toBe(false)
  })

  it.each(["VITE_USE_LOCAL_RELAY", "VITE_USE_TEST_RELAY"])("stays off when isolated by %s", async (flag) => {
    vi.stubEnv(flag, "true")
    const {directory, mock} = setup()
    await vi.waitFor(() => expect(directory.getSnapshot().hydrated).toBe(true))
    directory.setTrust(true, viewer)
    await vi.advanceTimersByTimeAsync(6000)
    expect(directory.getSnapshot().trust).toBeUndefined()
    expect(mock.pool.read.mock.calls.flatMap(([, filters]) => filters).some(f => f.kinds?.includes(10040))).toBe(false)
  })
})
