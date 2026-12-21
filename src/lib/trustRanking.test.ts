import {finalizeEvent, generateSecretKey, nip19} from "nostr-tools"
import {describe, expect, it, vi} from "vitest"

import {groupSiteResults} from "../OriginalPost"
import {signedServices} from "../test/adverts"
import baseline from "../test/wot-baseline.json"
import {DirectoryIndex} from "./directoryIndex"
import {partitionTrustResults} from "./trustResults"
import type {DirectorySearchResult, PostSource} from "./types"

const npub = "npub1sample"
const host = npub + ".fips"

function service(id: string, fields: Partial<DirectorySearchResult> = {}): DirectorySearchResult {
  return {
    id, kind: "services", npub, host, title: id, alias: "", summary: "", services: "",
    overlayEndpoints: "", overlayRelays: "", capabilities: "", protocol: "", badges: [],
    ...fields,
  }
}

function post(id: string, authorRank?: number, owner = false): PostSource {
  return {eventId: id, authorPubkey: id, createdAt: 1, owner, authorRank}
}

// The snapshot retains only relationships between posts, authors and links.
// Each link is [site index, ...post indices], in the original result order.
function baselineRows() {
  const posts = baseline.authorsByPost.map((author, index) => ({
    ...post(String(index), baseline.ranksByAuthor[author] ?? undefined), authorPubkey: String(author),
  }))
  return groupSiteResults(baseline.links.map(([site, ...indices], link) => {
    const npub = "npub1site" + site
    const host = npub + ".fips"
    return service(String(link), {
      npub, host, url: `${baseline.siteProtocols[site]}://${host}/${link}`,
      postSources: indices.map(index => posts[index]),
    })
  }))
}

describe("Web of Trust result groups", () => {
  it("reproduces the anonymized kind 1 baseline after grouping at every minimum", () => {
    const rows = baselineRows()
    const posts = rows.flatMap(row => "sources" in row ? [...row.sources.values()] : [])
    expect(baseline.links).toHaveLength(49)
    expect(new Set(posts.map(post => post.eventId)).size).toBe(35)
    expect(new Set(posts.map(post => post.authorPubkey)).size).toBe(12)
    expect(posts.filter(post => post.authorRank !== undefined)).toHaveLength(34)
    expect(rows).toHaveLength(20)
    const {visible, more} = partitionTrustResults(rows, "", 10)
    expect(visible).toHaveLength(18)
    expect(more).toHaveLength(2)

    // Highest rank in each measured card. One card has an unknown source.
    const ranks = [97, 94, null, 97, 41, 92, 96, 97, 82, 82, 86, 86, 94, 98, 82, 96, 98, 96, 5, 5]
    for (let minimum = 0; minimum <= 100; minimum++) {
      const partition = partitionTrustResults(rows, "", minimum)
      const keep = (_: unknown, i: number) => (ranks[i] ?? Infinity) >= minimum
      expect(partition.visible).toEqual(rows.filter(keep))
      expect(partition.more).toEqual(rows.filter((row, i) => !keep(row, i)))
    }
  })

  it("requires complete evidence below the minimum, counting rank zero and preserving both orders", () => {
    const zero = post("zero", 0)
    const rows = groupSiteResults([
      service("zero", {postSources: [zero]}),
      service("boundary", {postSources: [post("boundary", 10)]}),
      service("mixed low", {postSources: [zero, post("low", 9)]}),
      service("mixed missing", {postSources: [zero, post("unknown")]}),
      service("mixed high", {postSources: [zero, post("high", 99)]}),
      service("no sources"),
      service("low note", {postSources: [post("low", 1)]}),
    ])
    const original = rows.slice()
    const {visible, more} = partitionTrustResults(rows, "", 10)
    expect(more.map(row => row.id)).toEqual(["zero", "mixed low", "low note"])
    expect(visible.map(row => row.id)).toEqual([
      "boundary", "mixed missing", "mixed high", "no sources",
    ])
    expect(rows).toEqual(original)
    expect(partitionTrustResults(rows, "", 0)).toEqual({visible: rows, more: []})
  })

  it("keeps nodes, exits and owner posts", () => {
    const low = {postSources: [post("low", 0)]}
    const rows = groupSiteResults([
      service("node", {...low, kind: "nodes"}),
      service("exit", {...low, kind: "exits"}),
      service("post", {url: `https://${host}/`, postSources: [post("owner", 0, true)]}),
    ])
    expect(partitionTrustResults(rows, "", 100)).toEqual({visible: rows, more: []})
  })

  it.each(["expires", "is withdrawn"])("keeps a service visible until its signed owner advert %s", (transition) => {
    const now = 1_800_000_000
    vi.useFakeTimers({toFake: ["Date"]})
    try {
      vi.setSystemTime(now * 1000)
      const index = new DirectoryIndex()
      const key = generateSecretKey()
      const advert = signedServices(key, now, [{name: "Library", protocol: "https", port: 443}], now + 60)
      const mention = finalizeEvent({
        kind: 1, created_at: now, tags: [], content: `https://${nip19.npubEncode(advert.pubkey)}.fips/`,
      }, generateSecretKey())
      const ranks = new Map([[mention.pubkey, 0]])
      const results = () => partitionTrustResults(groupSiteResults(index.search("", "services", ranks)), "", 10)
      index.ingest(mention)
      index.ingest(advert)
      expect(results()).toMatchObject({
        visible: [{ownerService: {eventId: advert.id}, postSources: [{authorRank: 0, owner: false}]}], more: [],
      })
      const mentions = groupSiteResults(index.search("", "mentions", ranks))
      expect(partitionTrustResults(mentions, "", 10)).toMatchObject({visible: [], more: [{urls: [mention.content]}]})

      if (transition === "expires") {
        vi.setSystemTime((now + 60) * 1000)
        index.expire()
      } else {
        index.ingest(signedServices(key, now + 1, []))
      }
      expect(results()).toMatchObject({visible: [], more: [{urls: [mention.content]}]})
      expect(index.search("")[0].postSources?.[0].authorRank).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("uses every source and every address in an HTTP group, keeping exact matches accessible", () => {
    const first = service("first", {url: `https://${host}/a`, postSources: [post("first", 1)]})
    const second = service("second", {url: `https://${host}:443/b`, postSources: [post("second", 1)]})
    const rows = groupSiteResults([first, second])
    expect(rows).toHaveLength(1)
    for (const query of [npub, host, host.toUpperCase(), first.url!, `https://${host}/b/`, second.url!]) {
      expect(partitionTrustResults(rows, query, 10)).toEqual({visible: rows, more: []})
    }
    for (const query of ["", "npub1", `https://${host}:444/b`, `https://${host}/b?q=a`]) {
      expect(partitionTrustResults(rows, query, 10)).toEqual({visible: [], more: rows})
    }
    for (const extra of [post("missing"), post("boundary", 10), post("owner", 1, true)]) {
      const group = groupSiteResults([first, {...second, postSources: [extra]}])
      expect(partitionTrustResults(group, "", 10)).toEqual({visible: group, more: []})
    }
  })

  it("protects exact addresses while keeping separate WebSocket paths", () => {
    const rows = groupSiteResults([
      service("http", {url: `http://${host}/`, postSources: [post("http", 1)]}),
      service("ws-a", {url: `ws://${host}/a`, postSources: [post("a", 1)]}),
      service("ws-b", {url: `ws://${host}/b`, postSources: [post("b", 1)]}),
    ])
    expect(rows).toHaveLength(3)
    expect(partitionTrustResults(rows, host, 10).visible).toEqual(rows)
    expect(partitionTrustResults(rows, `http://${host}:80`, 10).visible).toEqual([rows[0]])
    expect(partitionTrustResults(rows, `ws://${host}:80/b`, 10).visible).toEqual([rows[2]])
  })
})
