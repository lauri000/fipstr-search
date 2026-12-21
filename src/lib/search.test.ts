import {describe, expect, it} from "vitest"

import {buildSearchIndex, searchDirectory} from "./search"
import type {DirectoryEntry} from "./types"

function entry(overrides: Partial<DirectoryEntry> = {}): DirectoryEntry {
  const npub = overrides.npub ?? "npub1alpharelaysample0000000000000000000000000000000000000000000"

  return {
    kind: "nodes",
    sourceCount: 1,
    lastSeenAt: 100,
    id: npub,
    npub,
    summary: "",
    services: [],
    badges: [],
    ...overrides,
  }
}

describe("search index", () => {
  it("matches a service by name, protocol, summary text and npub", () => {
    const alpha = entry({
      kind: "services", alias: "Alpha Relay", summary: "Community library",
      services: [{name: "Alpha Relay", protocol: "wss", port: "443"}],
    })
    const index = buildSearchIndex([alpha])

    expect(searchDirectory(index, "Alpha Relay")).toHaveLength(1)
    expect(searchDirectory(index, "wss")).toHaveLength(1)
    expect(searchDirectory(index, "library")).toHaveLength(1)
    expect(searchDirectory(index, alpha.npub)).toHaveLength(1)
  })

  it("matches overlay endpoint, relay, capability, protocol, and npub fields", () => {
    const overlayNode = entry({
      summary: "Overlay endpoints: UDP 203.0.113.45:2121 · UDP NAT · Tor relayexample.onion:8443",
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
    const exact = entry({id: "exact", alias: "Library", sourceCount: 1})
    const name = entry({id: "name", kind: "exits", alias: "Library North", sourceCount: 2})
    const summary = entry({id: "summary", kind: "services", alias: "Popular", summary: "Library", sourceCount: 100})
    const index = buildSearchIndex([summary, name, exact])

    expect(searchDirectory(index, "  LIBRARY ").map(({id}) => id)).toEqual(["exact", "name", "summary"])
    expect(searchDirectory(index, "Library", ["services", "exits"]).map(({id}) => id)).toEqual(["name", "summary"])
  })

  it("prefers an advertised transport over a rare URL path that mentions it", () => {
    const path = entry({
      id: "page", kind: "services", alias: "HTTP service", url: "http://example.fips/git/udp_client",
      services: [{name: "http", protocol: "http", port: "80", path: "/git/udp_client"}],
    })
    const nodes = Array.from({length: 12}, (_, i) => entry({
      id: `node-${i}`, badges: ["self-advert", "udp"],
      overlay: {
        protocol: "fips-overlay-v1", version: "1", signalRelays: [], stunServers: [],
        endpoints: [{transport: "udp", addr: "172.20.0.10:2121"}],
      },
    }))
    const index = buildSearchIndex([path, ...nodes])

    const matches = searchDirectory(index, "UDP")
    expect(matches).toHaveLength(13)
    expect(matches.at(-1)?.id).toBe("page")
    expect(searchDirectory(index, path.url!)[0].id).toBe("page")
  })

  it("browses services and exits before nodes by source count, event time, title and ID", () => {
    const entries = [
      entry({id: "node", kind: "nodes", sourceCount: 50, lastSeenAt: 1_000}),
      entry({id: "recent", kind: "exits", sourceCount: 1, lastSeenAt: 200}),
      entry({id: "strong", kind: "services", sourceCount: 2, lastSeenAt: 1}),
      entry({id: "b", kind: "services", sourceCount: 1, alias: "Book"}),
      entry({id: "a", kind: "exits", sourceCount: 1, alias: "Book"}),
      entry({id: "z", kind: "services", sourceCount: 1, alias: "Audio"}),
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
