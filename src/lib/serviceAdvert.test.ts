import Dexie from "dexie"
import {finalizeEvent, generateSecretKey, getPublicKey, matchFilter, nip19, verifyEvent} from "nostr-tools"
import {concat, NEVER, of} from "rxjs"
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest"

import {groupSiteResults} from "../OriginalPost"
import {fakeRelays} from "../test/fakeRelays"
import vectors from "../test/services-v1.json"
import {clearDirectoryState, db, loadDirectoryState, RELAYS_META_KEY} from "./db"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryService} from "./directoryService"
import {serviceAdvert, SERVICE_ID} from "./serviceAdvert"

const [initial, renamed, empty] = vectors
const now = initial.created_at
const secret = generateSecretKey()
const other = generateSecretKey()
const host = nip19.npubEncode(getPublicKey(secret))
const site = "https://" + host + ".fips"
const base = {name: "Library", protocol: "https", port: 443}
const content = (services: unknown[]) => JSON.stringify({identifier: SERVICE_ID, version: 1, services})

function signed(services: unknown[] = [base], time = now, raw = content(services), tags = initial.tags) {
  return finalizeEvent({kind: 37195, created_at: time, content: raw, tags}, secret)
}

function legacy(time = now) {
  return finalizeEvent({kind: 37195, created_at: time, content: "Human text", tags: [
    ["d", "catalog"], ["npub", host], ["alias", "Community"], ["service", "Website", "https", "443", "/"],
    ["service", "Shell", "22"], ["transport", "tcp", "example.org", "1234"],
  ]}, other)
}

async function restore() {
  const {announcements, syncState} = await loadDirectoryState()
  return new DirectoryIndex(announcements, syncState?.removed)
}

beforeEach(async () => {
  await clearDirectoryState()
  vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]})
  vi.setSystemTime(now * 1000)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe("owner service snapshots", () => {
  it("verifies the Rust vectors, replaces all rows and persists a withdrawal across stale writes", async () => {
    const index = new DirectoryIndex()
    expect(index.ingest(initial)).toBe(3)
    expect(index.ingest(initial)).toBe(0)
    expect(index.records.active.size).toBe(1)
    expect(index.search("")).toHaveLength(3)
    const chat = index.search("messaging")
    expect(chat).toMatchObject([{title: "Iris Chat", ownerService: {eventId: initial.id},
      url: "https://" + nip19.npubEncode(initial.pubkey) + ".fips:8443/chat/"}])
    await index.flush()
    const oldTab = await restore()
    expect(oldTab.search("messaging")).toHaveLength(1)
    oldTab.ingest(renamed)
    index.ingest(renamed)
    expect(index.search("New Chat")[0].id).toBe(chat[0].id)
    expect(index.search("")).toHaveLength(2)
    expect(index.search("messaging")).toHaveLength(0)
    index.ingest(empty)
    await index.flush()
    await oldTab.flush()
    const reopened = await restore()
    for (const event of [renamed, initial, empty]) reopened.ingest(event)
    expect(reopened.search("")).toEqual([])
    expect(reopened.records.removed.size).toBe(1)
  })

  it("ignores forged revisions and future timestamps and resolves ties in both orders", () => {
    const a = signed(), b = signed([{...base, name: "Books"}])
    for (const order of [[a, b], [b, a]]) {
      const index = new DirectoryIndex()
      for (const event of order) index.ingest(event)
      const newer = signed([], now + 1)
      for (const bad of [{...newer, sig: a.sig}, {...newer, id: b.id}, signed([], now + 601)]) index.ingest(bad)
      expect(index.search("")[0].ownerService?.eventId).toBe([a.id, b.id].sort()[0])
    }
  })

  it("accepts a bounded list and exact byte limit and rejects excessive lengths", () => {
    const index = new DirectoryIndex()
    const list = Array.from({length: 32}, (_, i) => ({...base, name: "🌻".repeat(80), port: i ? i : 65535}))
    const raw = content(list)
    const padded = raw + " ".repeat(16384 - new TextEncoder().encode(raw).length)
    expect(new DirectoryIndex().ingest(signed([], now, padded.slice(0, -1)))).toBe(32)
    expect(index.ingest(signed([], now, padded))).toBe(32)
    index.ingest(signed([], now + 1, padded + " "))
    expect(index.search("")).toHaveLength(0)
    index.ingest(signed([...list, base], now + 2))
    expect(index.search("")).toHaveLength(0)
  })

  it("accepts inclusive scalar and path byte limits with reordered tags", () => {
    const items = [
      {name: "x", description: "x", protocol: "x", port: 1},
      {name: "🌻".repeat(80), description: "🌻".repeat(280), protocol: "x".repeat(32),
        port: 65535, path: "/abc" + "🌻".repeat(511)},
    ]
    const event = signed(items, now, content(items), [["note", "info"], ...initial.tags.slice().reverse()])
    expect(new DirectoryIndex().ingest(event)).toBe(2)
  })

  it("treats each malformed signed replacement as an atomic removal", () => {
    const ok = signed()
    const badItems = [
      {host}, {port: 0}, {port: "1"}, {port: 65536}, {name: " x"}, {name: "x\nx"}, {name: "\ud800"},
      {name: ""}, {name: "🌻".repeat(81)}, {description: ""}, {description: "🌻".repeat(281)},
      {port: true}, {port: null}, {protocol: ""}, {protocol: "x".repeat(33)},
      {description: null}, {description: "a\u2066b"}, {protocol: "HTTP"}, {path: null},
      ...["//host", "x", "/x/..", "/.%2e?x", "/\\x", "/%", "/a b", "/" + "a".repeat(2048)].map(path => ({path})),
    ]
    const raw = content([base])
    const invalid = [
      ...badItems.map(fields => signed([{...base, ...fields}], now + 1)),
      signed([base, {...base, path: "/"}], now + 1),
      signed([base, {...base, port: 0}], now + 1),
      signed([], now + 1, raw.replace("443", "443e0")),
      ...["{", raw.replace('"version":', '"vers\\u0069on":1,"version":'),
        raw.replace('"port":', '"port":1,"port":'), raw.replace("443", "443.0"),
        raw.replace('"version":1', '"version":1,"other":null'), " ".repeat(33000)]
        .map(data => signed([], now + 1, data)),
      ...initial.tags.slice(1).flatMap(tag => [
        signed([], now + 1, raw, initial.tags.filter(t => t !== tag)),
        signed([], now + 1, raw, initial.tags.map(t => t === tag ? [...t, "extra"] : t)),
      ]),
      ...[...initial.tags, ["d", "alias"], ["service", "foo"], ["npub", host], ["alias", "x"], ["transport", "x"]]
        .map(tag => signed([], now + 1, raw, [...initial.tags, tag])),
      ...[String(now + 1), String(now + 86402), "1e10", "-1"].map(exp =>
        signed([], now + 1, raw, [...initial.tags.slice(0, 3), ["expiration", exp]])),
    ]
    for (const event of invalid) {
      const index = new DirectoryIndex()
      index.ingest(ok)
      index.ingest(event)
      index.ingest(ok)
      expect(index.search(""), event.content.slice(0, 200)).toEqual([])
      expect([...index.records.removed.values()]).toMatchObject([{eventId: event.id}])
    }
  })

  it("ignores signed legacy announcements before and after the matching owner advert", async () => {
    const index = new DirectoryIndex()
    const owner = signed()
    expect(index.ingest(legacy())).toBe(0)
    expect(index.ingest(owner)).toBe(1)
    expect(index.ingest(legacy(now + 1))).toBe(0)
    expect(index.revision).toBe(1)
    expect(index.records.removed.size).toBe(0)
    expect([...index.entries.values()]).toMatchObject([{sourceCount: 1, lastSeenAt: now}])
    expect(index.search("Website")).toEqual([])
    expect(index.search("Community")).toEqual([])
    await index.flush()
    const restored = await restore()
    expect(restored.search("")).toMatchObject([{title: "Library", ownerService: {eventId: owner.id}}])
    restored.ingest(signed([], now + 2))
    expect(restored.search("")).toEqual([])
  })

  it("keeps posts and overlay separate from owner services across exact matches and expiry", () => {
    const index = new DirectoryIndex()
    const overlay = finalizeEvent({kind: 37195, tags: [["d", "fips-overlay-v1"]], created_at: now,
      content: JSON.stringify({identifier: "fips-overlay-v1", version: 1, endpoints: [{transport: "tcp", addr: "nat"}]})}, secret)
    const mention = finalizeEvent({kind: 1, tags: [["t", "fips"]], created_at: now,
      content: ["/", "/chat", "/chat/", "/a?x=1#A", "/a?x=1#B"].map(p => site + p).join(" ")}, other)
    for (const event of [overlay, mention, signed([base, {...base, name: "Chat", path: "/chat"},
      {...base, name: "A", path: "/a?x=1#A"}, {...base, protocol: "ssh", name: "SSH", port: 22}])]) index.ingest(event)
    const rows = () => index.search("", ["services"])
    expect(rows()).toHaveLength(6)
    expect(groupSiteResults(rows())).toHaveLength(5)
    const root = rows().find(r => r.title === "Library")!
    expect(root).toMatchObject({summary: "", ownerService: {name: "Library"}, postSources: [{eventId: mention.id}]})
    expect(index.entries.get(root.id)?.sourceCount).toBe(2)
    expect(index.search("Chat").some(row => row.ownerService?.name === "Chat" && row.postSources)).toBe(true)
    vi.setSystemTime((now + 86400) * 1000)
    index.expire()
    expect(index.search("", ["nodes"])[0].overlayEndpoints).toBe("TCP nat")
    const fallback = rows().find(r => r.id === root.id)!
    expect(fallback.postSources).toMatchObject([{eventId: mention.id}])
    expect(fallback.ownerService).toBeUndefined()
    expect(groupSiteResults(rows())).toHaveLength(1)
    index.ingest(signed([], now + 2))
    expect(index.search("", ["nodes"])).toHaveLength(1)
  })

  it.each(["announcements", "revisions"])("recovers the exact version 4 %s row only once", async table => {
    await db.delete()
    const old = new Dexie(db.name)
    old.version(4).stores({announcements: "&id, targetNpub, authorPubkey, createdAt", meta: "&key", revisions: "&id"})
    const id = "37195:" + initial.pubkey + ":" + SERVICE_ID
    await old.table(table).put({id, eventId: renamed.id, createdAt: renamed.created_at})
    const overlay = {id: "37195:" + initial.pubkey + ":fips-overlay-v1", createdAt: 1, eventId: initial.id}
    await old.table("revisions").put(overlay)
    await old.table("meta").put({key: RELAYS_META_KEY, value: ["wss://example.test/"]})
    old.close()
    await db.open()
    const index = await restore()
    expect(index.ingest(initial)).toBe(0)
    expect(index.ingest(renamed)).toBe(2)
    expect(index.ingest(renamed)).toBe(0)
    await index.flush()
    expect((await restore()).search("")).toHaveLength(2)
    expect((await loadDirectoryState()).relays).toEqual(["wss://example.test/"])
    expect(await db.revisions.toArray()).toEqual([overlay])
  })
})

it.each(["idle", "resume"])("expires without new messages on %s", async mode => {
  vi.stubEnv("VITE_USE_LOCAL_RELAY", "true")
  const tags = [...initial.tags.slice(0, 3), ["expiration", String(now + 2)]]
  const client = fakeRelays([signed([base], now, content([base]), tags)])
  const service = new DirectoryService([], () => client)
  onTestFinished(service.start())
  await vi.waitFor(() => expect(service.getSnapshot().hydrated).toBe(true))
  expect(service.search("")).toHaveLength(1)
  if (mode === "idle") await vi.advanceTimersByTimeAsync(2000)
  else {
    vi.setSystemTime((now + 3) * 1000)
    window.dispatchEvent(new Event("pageshow"))
  }
  expect(service.search("")).toEqual([])
})

it("uses the first d tag only and isolates an expired winning owner revision", () => {
  const index = new DirectoryIndex()
  index.ingest(signed())
  const tags = [["d", "other"], ...initial.tags]
  expect(index.ingest(signed([], now + 1, content([]), tags))).toBe(0)
  expect(index.records.removed.size).toBe(0)
  expect(index.revision).toBe(1)
  expect(index.search("Library")).toHaveLength(1)
  vi.setSystemTime((now + 5) * 1000)
  index.ingest(signed([base], now + 1, content([base]), [...initial.tags.slice(0, 3), ["expiration", String(now + 3)]]))
  index.ingest(signed())
  expect(index.search("")).toEqual([])
})

it("distinguishes escaped bytes, protocol, ordered query, path case and fragments", () => {
  const index = new DirectoryIndex()
  const paths = ["/a", "/A", "/%61", "/a?x=1&b=2", "/a?b=2&x=1", "/a#x", "/a#X"]
  const services = paths.map(path => ({...base, path}))
  index.ingest(signed([...services, {...base, path: "/a", protocol: "wss"}]))
  index.ingest(finalizeEvent({kind: 1, tags: [], created_at: now, content: site + "/%61"}, other))
  expect(index.search("")).toHaveLength(8)
  expect(index.search("").filter(r => r.postSources)).toMatchObject([{ownerService: {path: "/%61"}}])
})

it("keeps the dedicated service history in one subscription during a burst of overlay events", async () => {
  const client = fakeRelays()
  vi.stubEnv("VITE_USE_LOCAL_RELAY", "true")
  client.read.mockImplementation((_url, filters, live) => {
    if (!live) return of("EOSE" as const)
    const overlay = {
      ...initial, created_at: now + 1, tags: [["d", "fips-overlay-v1"]],
      content: JSON.stringify({identifier: "fips-overlay-v1", version: 1, endpoints: [{transport: "tcp", addr: "nat"}]}),
    }
    // Fixtures stand in at the verified RelayClient boundary. Respect each filter's independent limit.
    const history = [...Array.from({length: 500}, (_, i) => ({
      ...overlay, id: (i + 1).toString(16).padStart(64, "0"), pubkey: (i + 1).toString(16).padStart(64, "0"),
    })), initial]
    const events = filters.flatMap(f => history.filter(e => matchFilter(f, e)).slice(0, f.limit))
    return concat(of(...events, ...events.slice(-1), "EOSE" as const), NEVER)
  })
  const service = new DirectoryService([], () => client)
  onTestFinished(service.start())
  await vi.waitFor(() => expect(service.getSnapshot().hydrated).toBe(true))
  expect(service.search("", ["services"])).toHaveLength(3)
  expect(service.search("", ["nodes"])).toHaveLength(500)
  const calls = client.read.mock.calls.filter(([, , live]) => live)
  expect(calls).toHaveLength(1)
  expect(calls[0][0]).toBe("ws://127.0.0.1:7777")
  expect(calls[0][1]).toContainEqual({kinds: [37195], "#d": [SERVICE_ID], limit: 250})
})

it("checks signature and creation time before changing the winner or a removal marker", () => {
  const valid = signed()
  const changed = signed([{...base, name: "Changed"}], now + 1)
  expect(verifyEvent(changed)).toBe(true)
  const index = new DirectoryIndex()
  index.ingest(valid)
  const invalid = [
    {...changed, content: content([])}, // Spreading also copies the cached verification symbol.
    {...changed, sig: valid.sig}, {...changed, id: valid.id}, signed([], now + 601),
    ...[-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(created_at => ({...changed, created_at})),
  ]
  for (const event of invalid) {
    index.ingest(event)
    expect(index.records.removed.size).toBe(0)
    expect(index.search("")).toMatchObject([{ownerService: {eventId: valid.id}}])
  }
  for (const offset of [599, 600]) {
    const next = signed([base], now + offset)
    index.ingest(next)
    expect(index.search("")).toMatchObject([{ownerService: {eventId: next.id}}])
  }
})

it("converges after all delivery orders, duplicate copies, tied revisions and reload", async () => {
  const unrelated = signed([{...base, name: "Another owner"}])
  const tie = finalizeEvent({kind: initial.kind, tags: initial.tags, content: initial.content, created_at: now}, other)
  const tiedEmpty = finalizeEvent({kind: initial.kind, tags: initial.tags, content: empty.content, created_at: now}, other)
  for (const order of ["012", "021", "102", "120", "201", "210"]) {
    await clearDirectoryState()
    let index = new DirectoryIndex()
    const pair = order.indexOf("0") < order.indexOf("1") ? [tie, tiedEmpty] : [tiedEmpty, tie]
    for (const [i, digit] of Array.from(order).entries()) {
      const event = vectors[Number(digit)]
      for (const item of [event, unrelated, pair[i % 2], event]) index.ingest(item)
      await index.flush()
      index = await restore()
    }
    for (const event of [...vectors, tie, tiedEmpty]) index.ingest(event)
    const expected = tie.id < tiedEmpty.id ? [unrelated.id, tie.id, tie.id, tie.id] : [unrelated.id]
    expect(index.search("").map(row => row.ownerService?.eventId).sort()).toEqual(expected.sort())
    expect([...index.records.removed.values()].map(row => row.eventId)).toContain(empty.id)
  }
})

it("expires exactly at the boundary, rejects a stale restore and accepts a newer list", async () => {
  const tags = initial.tags.slice(0, 3)
  const payload = content([base])
  for (const ttl of [1, 86400]) {
    await clearDirectoryState()
    vi.setSystemTime(now * 1000)
    const expiry = now + ttl
    const advert = signed([base], now, payload, [...tags, ["expiration", String(expiry)]])
    const index = new DirectoryIndex()
    index.ingest(advert)
    await index.flush()
    vi.setSystemTime(expiry * 1000 - 1)
    expect((await restore()).search("")).toHaveLength(1)
    vi.setSystemTime(expiry * 1000)
    const offline = await restore()
    expect(offline.search("")).toHaveLength(0)
    await offline.flush()
    const reloaded = await restore()
    expect(reloaded.ingest(advert)).toBe(0)
    const refreshed = signed([base], expiry, payload, [...tags, ["expiration", String(expiry + ttl)]])
    expect(reloaded.ingest(refreshed)).toBe(1)
  }
})

it("keeps all four implicit web defaults and per-node mentions distinct across owner edits", () => {
  const index = new DirectoryIndex()
  const second = nip19.npubEncode(getPublicKey(other))
  const services = ["http", "https", "ws", "wss"].map((protocol, i) => ({
    name: "Books", protocol, port: i % 2 ? 443 : 80,
  }))
  const urls = services.map(s => s.protocol + "://" + host + ".fips")
  const mention = finalizeEvent({kind: 1, created_at: now, tags: [],
    content: [...urls, site + "/", site + ":443", "https://" + second + ".fips/"].join(" ")}, other)
  const exit = finalizeEvent({kind: 30078, created_at: now, content: "",
    tags: [["d", "fips-exit"], ["v", "1"], ["access", "open"], ["expiration", String(now + 600)]]}, secret)
  for (const event of [mention, exit, signed(services)]) index.ingest(event)
  const rows = () => index.search("", ["services"])
  expect(rows()).toHaveLength(5)
  for (const {protocol, port} of services) {
    expect(rows().find(r => r.ownerService?.protocol === protocol)).toMatchObject({
      url: protocol + "://" + host + ".fips:" + port + "/",
      ownerService: {port: String(port)}, postSources: [{eventId: mention.id, owner: false}],
    })
  }
  const source = rows().find(r => r.npub === second)!.postSources![0]
  expect(source).toMatchObject({eventId: mention.id, owner: true})
  const receive = vi.fn()
  const stop = index.posts.watch(source, receive)
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({content: mention.content}))
  stop()
  const id = rows().find(r => r.ownerService?.protocol === "http")!.id
  index.ingest(signed([{...services[0], name: "Reference"}], now + 1))
  expect(index.search("Books")).toHaveLength(0)
  expect(index.search("Reference")).toMatchObject([{id, postSources: [{eventId: mention.id}]}])
  index.ingest(signed([], now + 2))
  expect(rows()).toHaveLength(5)
  expect(rows().every(r => !r.ownerService && r.postSources?.[0].eventId === mention.id)).toBe(true)
  expect(index.search("", ["exits"])).toHaveLength(1)
})

it("preserves unrelated settings and the newest migration marker across a second database open", async () => {
  await db.delete()
  const old = new Dexie(db.name)
  old.version(4).stores({announcements: "&id, targetNpub, authorPubkey, createdAt", meta: "&key", revisions: "&id"})
  const id = "37195:" + initial.pubkey + ":" + SERVICE_ID
  await old.table("announcements").put({id: "legacy", authorPubkey: initial.pubkey,
    tags: initial.tags, eventId: renamed.id, createdAt: renamed.created_at})
  await old.table("revisions").put({id, eventId: initial.id, createdAt: initial.created_at})
  const preferences = [
    {key: "expanded", value: true},
    {key: "sync-state", value: {lastSyncAt: 1234}},
    {key: "relays", value: ["wss://saved.example/"]},
  ]
  await old.table("meta").bulkPut(preferences)
  old.close()
  await db.open()
  const before = await loadDirectoryState()
  expect(before.announcements).toEqual([])
  expect(before.syncState).toMatchObject({lastSyncAt: 1234, removed: [{id, eventId: renamed.id, revalidate: true}]})
  const index = await restore()
  expect(index.ingest(initial)).toBe(0)
  expect(index.ingest(renamed)).toBe(2)
  expect(index.ingest(renamed)).toBe(0)
  await index.flush()
  db.close()
  await db.open()
  const next = await restore()
  expect(next.search("")).toHaveLength(2)
  expect(next.records.removed.size).toBe(0)
  next.ingest(empty)
  await next.flush()
  db.close()
  await db.open()
  const state = await loadDirectoryState()
  expect(state).toMatchObject({expanded: true, relays: ["wss://saved.example/"], announcements: []})
  expect(state.syncState?.removed).toEqual([{id, eventId: empty.id, createdAt: empty.created_at}])
})

it("does not revive a withdrawal after a stale tab retries an interrupted write", async () => {
  const first = new DirectoryIndex()
  first.ingest(initial)
  await first.flush()
  const stale = await restore()
  stale.ingest(renamed)
  vi.spyOn(db.meta, "put").mockImplementationOnce(() => { throw new Error("quota") })
  await expect(stale.flush()).rejects.toThrow("quota")
  expect((await restore()).search("")).toHaveLength(3)
  first.ingest(empty)
  await first.flush()
  await stale.flush()
  const reopened = await restore()
  expect(reopened.search("")).toEqual([])
  expect(reopened.ingest(renamed)).toBe(0)
  expect([...reopened.records.removed.values()]).toMatchObject([{eventId: empty.id}])
})

// Copy the Rust test generator's JSONL output to coverage/services-v1.corpus.jsonl to run this comparison.
const [corpus] = Object.values(import.meta.glob<string>("../../coverage/services-v1.corpus.jsonl",
  {eager: true, import: "default", query: "?raw"}))
if (corpus) it("decodes the generated Rust corpus without losing any accepted service", () => {
  const cases = corpus.trimEnd().split("\n")
  expect(cases).toHaveLength(1000)
  for (const [seed, line] of cases.entries()) {
    const row = JSON.parse(line)
    expect(row.seed).toBe(seed)
    const result = serviceAdvert(signed([], now, row.raw), now)
    if (row.accepted) {
      const expected = JSON.parse(row.raw).services.map((item: {port: number}) => ({...item, port: String(item.port)}))
      expect(result?.services, "seed " + seed).toEqual(expected)
    } else {
      expect(result, "seed " + seed).toBeNull()
    }
  }
}, 60_000)
