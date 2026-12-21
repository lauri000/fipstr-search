import {finalizeEvent, getPublicKey, nip19, type Event} from "nostr-tools"
import {Subject, throwError} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {fakeRelays} from "../test/fakeRelays"
import {clearDirectoryState, loadDirectoryState} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryService} from "./directoryService"
import type {PostSource} from "./types"

const now = 1_800_000_000
const key = new Uint8Array(32).fill(1)
const other = new Uint8Array(32).fill(2)
const host = "https://" + nip19.npubEncode(getPublicKey(key)) + ".fips"
const search = "wss://search.example/"
const profiles = "wss://profiles.example/"

function note(path: string, signer = key, tags: string[][] = [["t", "fips"]]) {
  return finalizeEvent({kind: 1, created_at: now, content: "Try " + host + path, tags}, signer)
}

function profile(data: unknown, age = 0, signer = key, tags: string[][] = []) {
  return finalizeEvent({kind: 0, created_at: now - age, content: JSON.stringify(data), tags}, signer)
}

function source(event: Event): PostSource {
  return {eventId: event.id, authorPubkey: event.pubkey, createdAt: event.created_at, owner: true}
}

function restored(...events: Event[]) {
  const index = new DirectoryIndex()
  for (const event of events) index.ingest(event)
  const reloaded = new DirectoryIndex([...index.records.active.values()])
  onTestFinished(() => reloaded.posts.stop())
  return reloaded
}

const tick = (ms = 100) => vi.advanceTimersByTimeAsync(ms)

describe("original post details", () => {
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

  it("reuses discovered text without looking up posts or profiles when revealing more results", async () => {
    const post = note("/more")
    const index = restored(post)
    const client = fakeRelays()
    index.posts.connect(client, [search], [profiles])
    const listener = vi.fn()
    const stop = index.posts.watch(source(post), listener, true)
    expect(listener).toHaveBeenCalledWith({content: undefined})
    await tick()
    index.ingest(post)
    expect(listener).toHaveBeenLastCalledWith({content: post.content})
    await tick()
    expect(client.read).not.toHaveBeenCalled()
    stop()
  })

  it("uses the original verified note immediately, shares one profile lookup and persists no post text", async () => {
    const post = note("/a and " + host + "/b")
    const client = fakeRelays([post, profile({name: "alice", display_name: "Alice", picture: "https://images.example/a"})])
    const service = new DirectoryService([profiles], () => client)
    onTestFinished(service.start())
    await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
    await tick(300)
    const cards = service.search("", ["services"])
    expect(cards).toHaveLength(2)
    const requests = () => client.read.mock.calls.filter(([, filters]) => filters.some((f) => f.ids || f.kinds?.includes(0)))
    expect(requests()).toEqual([])
    const first = vi.fn()
    const second = vi.fn()
    const {watchPost} = service
    const off = watchPost(cards[0].postSources![0], first)
    watchPost(cards[1].postSources![0], second)
    expect(first).toHaveBeenLastCalledWith({content: post.content})
    off()
    await tick()
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenLastCalledWith({content: post.content, name: "Alice", picture: "https://images.example/a"})
    expect(requests()).toEqual(["wss://relay.damus.io/", "wss://nos.lol/"].map((url) =>
      [url, [{kinds: [0], authors: [post.pubkey], limit: 1}], false]))
    const cached = await loadDirectoryState()
    expect(cached.announcements).toHaveLength(1)
    expect(JSON.stringify(cached)).not.toContain(post.content)
  })

  it("restores text from a duplicate discovery event without a revision or a second note read", async () => {
    const post = note("/guide")
    const index = restored(post)
    const client = fakeRelays()
    index.posts.connect(client, [search], [profiles])
    const listener = vi.fn()
    index.posts.watch(source(post), listener)
    expect(index.ingest(post)).toBe(0)
    expect(index.revision).toBe(0)
    expect(listener).toHaveBeenLastCalledWith({content: post.content})
    await tick()
    expect(client.read).toHaveBeenCalledOnce()
    expect(client.read).toHaveBeenCalledWith(profiles, [{kinds: [0], authors: [post.pubkey], limit: 1}], false)
  })

  it("batches missing IDs and unique authors, ignores forged replies and keeps the latest matching profile", async () => {
    const a = note("/a")
    const b = note("/b")
    const c = note("/c", other)
    const index = restored(a, b, c)
    const client = fakeRelays()
    const replies = new Subject<Event | "EOSE">()
    client.read.mockReturnValue(replies)
    index.posts.connect(client, [search], [profiles])
    const listener = vi.fn()
    index.posts.watch(source(a), listener)
    index.posts.watch(source(a), vi.fn())
    index.posts.watch(source(b), vi.fn())
    index.posts.watch(source(c), vi.fn())
    await tick()
    expect(client.read.mock.calls).toEqual([
      [search, [{kinds: [1], ids: [a.id, b.id, c.id], limit: 3}], false],
      [profiles, [{kinds: [0], authors: [a.pubkey, c.pubkey], limit: 2}], false],
    ])
    replies.next({...structuredClone(a), content: "forged"})
    replies.next(profile({name: "Other"}, 1, other))
    replies.next(profile({name: "Stale"}, 0, key, [["expiration", String(now)]]))
    replies.next({...structuredClone(profile({name: "Forged"})), sig: "0".repeat(128)})
    replies.next(profile({display_name: {invalid: true}}))
    expect(listener).toHaveBeenCalledOnce()
    replies.next(profile({name: "Latest", picture: "javascript:alert(1)"}, 1))
    replies.next(profile({name: "Old"}, 2))
    replies.next(a)
    expect(listener).toHaveBeenLastCalledWith({name: "Latest", content: a.content})
    replies.complete()
    await tick()
    expect(client.read).toHaveBeenCalledTimes(2)
  })

  it("retries misses with a delay and cancels pending and in-flight work after the last listener leaves", async () => {
    const post = note("/retry")
    const index = restored(post)
    const client = fakeRelays()
    const replies = new Subject<Event | "EOSE">()
    client.read.mockReturnValueOnce(throwError(() => new Error("offline"))).mockReturnValue(replies)
    index.posts.connect(client, [search], [search])
    const listener = vi.fn()
    index.posts.watch(source(post), listener)()
    await tick()
    expect(client.read).not.toHaveBeenCalled()
    const stop = index.posts.watch(source(post), listener)
    await tick(10_000)
    expect(client.read).toHaveBeenCalledOnce()
    await tick(51_000)
    expect(client.read).toHaveBeenCalledTimes(2)
    expect(replies.observed).toBe(true)
    replies.next(post)
    expect(listener).toHaveBeenLastCalledWith({content: post.content})
    stop()
    expect(replies.observed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("drops expired sources and never loads unrelated or oversized notes", async () => {
    const active = note("/short", key, [["expiration", String(now + 2)]])
    const expired = note("/expired", key, [["expiration", String(now)]])
    const huge = note("/huge " + "x".repeat(32_769))
    const index = restored(active, expired, huge)
    const client = fakeRelays([active, expired, huge])
    index.posts.connect(client, [search], [profiles])
    const ignored = vi.fn()
    index.posts.watch(source(expired), ignored)
    index.posts.watch(source(huge), ignored)
    index.posts.watch({...source(active), authorPubkey: getPublicKey(other)}, ignored)
    await tick()
    expect(ignored).not.toHaveBeenCalled()
    expect(client.read).not.toHaveBeenCalled()
    const listener = vi.fn()
    index.posts.watch(source(active), listener)
    await tick()
    expect(listener).toHaveBeenLastCalledWith({content: active.content})
    await tick(2_000)
    index.expire()
    expect(listener).toHaveBeenLastCalledWith({})
    expect(index.search("")).toEqual([])
  })

  it.each([
    ["VITE_USE_LOCAL_RELAY", "ws://127.0.0.1:7777"],
    ["VITE_USE_TEST_RELAY", "wss://temp.iris.to/"],
  ])("keeps all detail reads inside %s and cancels them on shutdown", async (mode, relay) => {
    const post = note("/isolated")
    const initial = new DirectoryIndex()
    initial.ingest(post)
    await initial.flush()
    vi.stubEnv(mode, "1")
    const client = fakeRelays()
    const pending = new Subject<Event | "EOSE">()
    const read = client.read.getMockImplementation()!
    client.read.mockImplementation((url, filters, live) =>
      filters.some((f) => f.ids) ? pending : read(url, filters, live))
    const service = new DirectoryService([profiles], () => client)
    const stop = service.start()
    onTestFinished(stop)
    await vi.waitFor(() => expect(service.getSnapshot().syncing).toBe(false))
    service.watchPost(source(post), vi.fn())
    await tick()
    expect(new Set(client.read.mock.calls.map(([url]) => url))).toEqual(new Set([relay]))
    expect(client.read).toHaveBeenCalledWith(relay, [
      {kinds: [1], ids: [post.id], limit: 1},
      {kinds: [0], authors: [post.pubkey], limit: 1},
    ], false)
    expect(pending.observed).toBe(true)
    stop()
    expect(pending.observed).toBe(false)
  })
})
