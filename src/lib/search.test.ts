import {describe, expect, it} from "vitest"

import {buildSearchIndex, searchDirectory} from "./search"
import type {DirectoryEntry} from "./types"

function node(overrides: Partial<DirectoryEntry> = {}): DirectoryEntry {
  const npub = overrides.npub ?? "npub1alpharelaysample0000000000000000000000000000000000000000000"

  return {
    kind: "nodes",
    sourceCount: overrides.announcementCount ?? 2,
    lastSeenAt: 100,
    id: npub,
    npub,
    alias: overrides.alias ?? "Alpha Relay",
    summary: overrides.summary ?? "Services: http:80 · Transports: udp 172.20.0.10:2121",
    transports: overrides.transports ?? [{protocol: "udp", addr: "172.20.0.10", port: "2121"}],
    services: overrides.services ?? [{name: "http", port: "80"}],
    tags:
      overrides.tags ??
      [
        ["d", "node-a"],
        ["npub", npub],
        ["alias", "Alpha Relay"],
        ["transport", "udp", "172.20.0.10", "2121"],
        ["service", "http", "80"],
      ],
    content: overrides.content ?? "",
    announcementCount: overrides.announcementCount ?? 2,
    announcerPubkeys: overrides.announcerPubkeys ?? ["a".repeat(64), "b".repeat(64)],
    canonicalAnnouncementId: overrides.canonicalAnnouncementId ?? `${"a".repeat(64)}:${npub}`,
    canonicalEventId: overrides.canonicalEventId ?? "1".repeat(64),
    canonicalAuthorPubkey: overrides.canonicalAuthorPubkey ?? "a".repeat(64),
    hasAnnouncement: overrides.hasAnnouncement ?? true,
    hasOverlayAdvert: overrides.hasOverlayAdvert ?? false,
    canReannounce: overrides.canReannounce ?? true,
    badges: overrides.badges ?? ["announcement"],
    ...overrides,
  }
}

describe("search index", () => {
  it("matches alias, service, transport, summary text, and npub", () => {
    const alpha = node()
    const index = buildSearchIndex([alpha])

    expect(searchDirectory(index, "Alpha Relay")).toHaveLength(1)
    expect(searchDirectory(index, "http")).toHaveLength(1)
    expect(searchDirectory(index, "172.20.0.10")).toHaveLength(1)
    expect(searchDirectory(index, alpha.npub)).toHaveLength(1)
  })

  it("matches overlay endpoint, relay, capability, protocol, and npub fields", () => {
    const overlayNode = node({
      alias: undefined,
      summary: "Overlay endpoints: UDP 203.0.113.45:2121 · UDP NAT · Tor relayexample.onion:8443",
      services: [],
      transports: [],
      announcementCount: 0,
      announcerPubkeys: [],
      hasAnnouncement: false,
      hasOverlayAdvert: true,
      canReannounce: false,
      badges: ["self-advert", "udp", "tor", "nat", "stun"],
      overlay: {
        protocol: "fips-overlay-v1",
        version: "1",
        endpoints: [
          {transport: "udp", addr: "203.0.113.45:2121"},
          {transport: "udp", addr: "nat"},
          {transport: "tor", addr: "relayexample.onion:8443"},
        ],
        signalRelays: ["wss://relay.damus.io"],
        stunServers: ["stun:stun.l.google.com:19302"],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
    })
    const index = buildSearchIndex([overlayNode])

    expect(searchDirectory(index, "203.0.113.45")).toHaveLength(1)
    expect(searchDirectory(index, "nat")).toHaveLength(1)
    expect(searchDirectory(index, "stun")).toHaveLength(1)
    expect(searchDirectory(index, "tor")).toHaveLength(1)
    expect(searchDirectory(index, "relay.damus")).toHaveLength(1)
    expect(searchDirectory(index, "fips-overlay-v1")).toHaveLength(1)
    expect(searchDirectory(index, overlayNode.npub)).toHaveLength(1)
  })

  it("ranks exact names and then text relevance above popularity across kinds", () => {
    const exact = node({id: "exact", alias: "Library", sourceCount: 1})
    const name = node({id: "name", kind: "exits", alias: "Library North", sourceCount: 2})
    const summary = node({id: "summary", kind: "services", alias: "Popular", summary: "Library", sourceCount: 100})
    const index = buildSearchIndex([summary, name, exact])

    expect(searchDirectory(index, "  LIBRARY ").map(({id}) => id)).toEqual(["exact", "name", "summary"])
    expect(searchDirectory(index, "Library", ["services", "exits"]).map(({id}) => id)).toEqual(["name", "summary"])
  })

  it("prefers an advertised transport over a rare URL path that mentions it", () => {
    const path = node({
      id: "page", kind: "services", alias: "HTTP service", url: "http://example.fips/git/udp_client",
      services: [{name: "http", protocol: "http", port: "80", path: "/git/udp_client"}],
      transports: [], summary: "",
    })
    const nodes = Array.from({length: 12}, (_, i) => node({id: `node-${i}`}))
    const index = buildSearchIndex([path, ...nodes])

    const matches = searchDirectory(index, "UDP")
    expect(matches).toHaveLength(13)
    expect(matches.at(-1)?.id).toBe("page")
    expect(searchDirectory(index, path.url!)[0].id).toBe("page")
  })

  it("browses services and exits before nodes by source count, event time, title and ID", () => {
    const entries = [
      node({id: "node", kind: "nodes", sourceCount: 50, lastSeenAt: 1_000}),
      node({id: "recent", kind: "exits", sourceCount: 1, lastSeenAt: 200}),
      node({id: "strong", kind: "services", sourceCount: 2, lastSeenAt: 1}),
      node({id: "b", kind: "services", sourceCount: 1, alias: "Book"}),
      node({id: "a", kind: "exits", sourceCount: 1, alias: "Book"}),
      node({id: "z", kind: "services", sourceCount: 1, alias: "Audio"}),
    ]
    const expected = ["strong", "recent", "z", "a", "b", "node"]
    for (const items of [entries, [...entries].reverse()]) {
      const index = buildSearchIndex(items)
      expect(searchDirectory(index, "").map(({id}) => id)).toEqual(expected)
      expect(searchDirectory(index, "   ", []).map(({id}) => id)).toEqual(expected)
      expect(searchDirectory(index, "", ["exits", "nodes", "exits"]).map(({id}) => id)).toEqual(["recent", "a", "node"])
    }
  })
})
