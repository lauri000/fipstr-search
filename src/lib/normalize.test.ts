import {describe, expect, it} from "vitest"
import {generateSecretKey, getPublicKey, nip19, type Event} from "nostr-tools"

import {
  announcementKey,
  getNodeTitle,
  normalizeAnnouncementEvent,
} from "./normalize"
import {DirectoryRecords} from "./directoryRecords"
import {DirectoryIndex} from "./directoryIndex"
import type {AnnouncementRecord} from "./types"

function buildDirectoryNodes(records: Iterable<AnnouncementRecord>) {
  return new Map([...new DirectoryIndex([...records]).entries].filter(([, entry]) => entry.kind === "nodes"))
}

function buildDirectoryServices(records: Iterable<AnnouncementRecord>) {
  return new Map([...new DirectoryIndex([...records]).entries].filter(([, entry]) => entry.kind === "services"))
}

function takeLatestAnnouncements(events: Event[]) {
  const records = new DirectoryRecords()
  for (const event of events) records.apply(event)
  return records.active
}

function hex(char: string) {
  return char.repeat(64)
}

function npubFor(pubkey: string) {
  return nip19.npubEncode(pubkey)
}

function makeEvent({
  pubkey = hex("a"),
  id = hex("1"),
  created_at = 1,
  targetNpub = npubFor(hex("a")),
  tags,
  content = "",
}: Partial<Event> & {targetNpub?: string} = {}): Event {
  return {
    kind: 37195,
    pubkey,
    id,
    sig: hex("f"),
    created_at,
    tags:
      tags ??
      [
        ["d", "node-a"],
        ["npub", targetNpub],
        ["alias", "Alpha Relay"],
        ["transport", "udp", "172.20.0.10", "2121"],
        ["service", "http", "80"],
      ],
    content,
  }
}

function makeOverlayEvent({
  pubkey = hex("a"),
  id = hex("f"),
  created_at = 100,
  tags,
  content,
  expiresAt = Math.floor(Date.now() / 1000) + 3600,
}: Partial<Event> & {expiresAt?: number} = {}): Event {
  return {
    kind: 37195,
    pubkey,
    id,
    sig: hex("e"),
    created_at,
    tags:
      tags ??
      [
        ["d", "fips-overlay-v1"],
        ["protocol", "fips-overlay-v1"],
        ["version", "1"],
        ["expiration", String(expiresAt)],
      ],
    content:
      content ??
      JSON.stringify({
        identifier: "fips-overlay-v1",
        version: 1,
        endpoints: [
          {transport: "udp", addr: "203.0.113.45:2121"},
          {transport: "udp", addr: "nat"},
          {transport: "tor", addr: "relayexample.onion:8443"},
        ],
        signalRelays: ["wss://relay.damus.io"],
        stunServers: ["stun:stun.l.google.com:19302"],
      }),
  }
}

describe("normalizeAnnouncementEvent", () => {
  it("turns a discovery announcement into an announcement record", () => {
    const event = makeEvent()
    const record = normalizeAnnouncementEvent(event)

    expect(record).not.toBeNull()
    expect(record?.source).toBe("announcement")
    expect(record?.targetNpub).toBe(npubFor(event.pubkey))
    expect(record?.id).toBe(announcementKey(event.pubkey, "node-a"))
    expect(record?.summary).toContain("Services: http:80")
  })

  it("ignores announcements without the required npub tag", () => {
    const record = normalizeAnnouncementEvent(makeEvent({tags: [["d", "node-a"], ["alias", "Alpha Relay"]]}))

    expect(record).toBeNull()
  })

  it("turns a valid FIPS overlay advert into an overlay record", () => {
    const event = makeOverlayEvent()
    const record = normalizeAnnouncementEvent(event)

    expect(record).not.toBeNull()
    expect(record?.source).toBe("overlay")
    expect(record?.targetNpub).toBe(npubFor(event.pubkey))
    expect(record?.id).toBe(announcementKey(event.pubkey, "fips-overlay-v1"))
    expect(record?.overlay?.endpoints).toHaveLength(3)
    expect(record?.overlay?.signalRelays).toEqual(["wss://relay.damus.io"])
    expect(record?.overlay?.stunServers).toEqual(["stun:stun.l.google.com:19302"])
    expect(record?.summary).toContain("Overlay endpoints: UDP 203.0.113.45:2121")
  })

  it("ignores malformed or expired FIPS overlay adverts", () => {
    const currentSecs = 1_000
    const cases = [
      makeOverlayEvent({content: "{not json"}),
      makeOverlayEvent({
        content: JSON.stringify({
          identifier: "wrong",
          version: 1,
          endpoints: [{transport: "udp", addr: "203.0.113.45:2121"}],
        }),
      }),
      makeOverlayEvent({
        content: JSON.stringify({
          identifier: "fips-overlay-v1",
          version: 2,
          endpoints: [{transport: "udp", addr: "203.0.113.45:2121"}],
        }),
      }),
      makeOverlayEvent({
        content: JSON.stringify({
          identifier: "fips-overlay-v1",
          version: 1,
          endpoints: [],
        }),
      }),
      makeOverlayEvent({expiresAt: 999}),
    ]

    for (const event of cases) {
      expect(normalizeAnnouncementEvent(event, currentSecs)).toBeNull()
    }
  })
})

describe("grouped discovery aggregation", () => {
  it("collapses self-announcement and third-party re-announcement into one target row", () => {
    const selfPubkey = hex("a")
    const thirdPartyPubkey = hex("b")
    const targetNpub = npubFor(selfPubkey)
    const self = makeEvent({pubkey: selfPubkey, targetNpub, id: hex("1"), created_at: 10})
    const repost = makeEvent({pubkey: thirdPartyPubkey, targetNpub, id: hex("2"), created_at: 11})

    const announcements = takeLatestAnnouncements([self, repost])
    const nodes = buildDirectoryNodes(announcements.values())
    const node = nodes.get(targetNpub)

    expect(nodes.size).toBe(1)
    expect(node?.announcementCount).toBe(2)
    expect(node?.canonicalAuthorPubkey).toBe(selfPubkey)
    expect(getNodeTitle(node!)).toBe("Alpha Relay")
  })

  it("counts unique announcers rather than raw events", () => {
    const targetPubkey = hex("c")
    const authorPubkey = hex("d")
    const targetNpub = npubFor(targetPubkey)
    const older = makeEvent({pubkey: authorPubkey, targetNpub, id: hex("3"), created_at: 10})
    const newer = makeEvent({pubkey: authorPubkey, targetNpub, id: hex("4"), created_at: 11})

    const announcements = takeLatestAnnouncements([older, newer])

    const node = buildDirectoryNodes(announcements.values()).get(targetNpub)

    expect(announcements.size).toBe(1)
    expect(node?.announcementCount).toBe(1)
    expect(node?.canonicalEventId).toBe(newer.id)
  })

  it("lets one author announce multiple targets", () => {
    const authorPubkey = hex("e")
    const targetOne = npubFor(hex("1"))
    const targetTwo = npubFor(hex("2"))
    const announcements = takeLatestAnnouncements([
      makeEvent({pubkey: authorPubkey, targetNpub: targetOne, id: hex("5")}),
      makeEvent({pubkey: authorPubkey, tags: [["d", "node-b"], ["npub", targetTwo]], id: hex("6")}),
    ])

    const nodes = buildDirectoryNodes(announcements.values())

    expect(nodes.size).toBe(2)
    expect(nodes.get(targetOne)?.announcementCount).toBe(1)
    expect(nodes.get(targetTwo)?.announcementCount).toBe(1)
  })

  it("falls back to the newest third-party announcement when there is no self-announcement", () => {
    const targetNpub = npubFor(hex("7"))
    const older = makeEvent({
      pubkey: hex("8"),
      targetNpub,
      id: hex("7"),
      created_at: 10,
      tags: [
        ["d", "target-x"],
        ["npub", targetNpub],
        ["alias", "Old Mirror"],
        ["service", "http", "80"],
      ],
    })
    const newer = makeEvent({
      pubkey: hex("9"),
      targetNpub,
      id: hex("8"),
      created_at: 12,
      tags: [
        ["d", "target-x"],
        ["npub", targetNpub],
        ["alias", "New Mirror"],
        ["service", "http", "80"],
      ],
    })

    const node = buildDirectoryNodes(takeLatestAnnouncements([older, newer]).values()).get(targetNpub)

    expect(node?.alias).toBe("New Mirror")
    expect(node?.canonicalEventId).toBe(newer.id)
  })

  it("collapses duplicate relay copies down to one latest announcement per author and d tag", () => {
    const pubkey = hex("b")
    const targetNpub = npubFor(hex("f"))
    const oldest = makeEvent({pubkey, targetNpub, created_at: 10, id: hex("8")})
    const newest = makeEvent({pubkey, targetNpub, created_at: 12, id: hex("9")})
    const sameTimestampLoser = makeEvent({pubkey, targetNpub, created_at: 12, id: hex("e")})

    const latestAnnouncements = takeLatestAnnouncements([oldest, sameTimestampLoser, newest])
    const record = latestAnnouncements.get(announcementKey(pubkey, "node-a"))

    expect(latestAnnouncements.size).toBe(1)
    expect(record?.eventId).toBe(newest.id)
  })

  it("builds an overlay-only node from a FIPS overlay advert", () => {
    const event = makeOverlayEvent({pubkey: hex("a")})
    const announcements = takeLatestAnnouncements([event])
    const targetNpub = npubFor(event.pubkey)
    const node = buildDirectoryNodes(announcements.values()).get(targetNpub)

    expect(node?.hasAnnouncement).toBe(false)
    expect(node?.hasOverlayAdvert).toBe(true)
    expect(node?.canReannounce).toBe(false)
    expect(node?.announcementCount).toBe(0)
    expect(node?.badges).toEqual(["self-advert", "udp", "tor", "nat", "stun"])
    expect(node?.summary).toContain("Overlay endpoints: UDP 203.0.113.45:2121")
  })

  it("merges a human announcement and overlay advert for the same node", () => {
    const pubkey = hex("a")
    const targetNpub = npubFor(pubkey)
    const announcement = makeEvent({pubkey, targetNpub, id: hex("1"), created_at: 10})
    const overlay = makeOverlayEvent({pubkey, id: hex("2"), created_at: 11})
    const announcements = takeLatestAnnouncements([announcement, overlay])
    const node = buildDirectoryNodes(announcements.values()).get(targetNpub)

    expect(announcements.size).toBe(2)
    expect(node?.hasAnnouncement).toBe(true)
    expect(node?.hasOverlayAdvert).toBe(true)
    expect(node?.canReannounce).toBe(true)
    expect(getNodeTitle(node!)).toBe("Alpha Relay")
    expect(node?.summary).toContain("Services: http:80")
    expect(node?.summary).toContain("Overlay endpoints")
    expect(node?.badges).toEqual(["announcement", "self-advert", "udp", "tor", "nat", "stun"])
  })

  it("keeps self-announcements and self-adverts from colliding in the cache key", () => {
    const pubkey = hex("c")
    const targetNpub = npubFor(pubkey)
    const announcement = makeEvent({pubkey, targetNpub, id: hex("a"), created_at: 10})
    const overlay = makeOverlayEvent({pubkey, id: hex("b"), created_at: 11})
    const announcements = takeLatestAnnouncements([announcement, overlay])

    expect(announcements.has(announcementKey(pubkey, "node-a"))).toBe(true)
    expect(announcements.has(announcementKey(pubkey, "fips-overlay-v1"))).toBe(true)
  })
})

describe("service endpoints", () => {
  const target = npubFor(hex("a"))
  const base = [["d", "one"], ["npub", target], ["alias", "Example"]]

  it("preserves protocols, explicit ports and paths across different d tags", () => {
    const first = makeEvent({tags: [...base, ["service", "https", "443", "/one"], ["service", "Relay", "wss", "8443", "/chat"]]})
    const second = makeEvent({id: hex("2"), tags: [
      ["d", "two"], ["npub", target], ["service", "Site", "443", "https", "/two?q=1"],
      ["service", "ssh", "22"], ["service", "Legacy", "80"], ["service", "http", "70000"],
    ]})
    const records = takeLatestAnnouncements([first, second, first, makeOverlayEvent()])
    const services = [...buildDirectoryServices(records.values()).values()]
    expect(services).toHaveLength(5)
    expect(services.map((service) => service.url)).toEqual([
      `https://${target}.fips:443/one`, `wss://${target}.fips:8443/chat`, `https://${target}.fips:443/two?q=1`,
      undefined, undefined,
    ])
    const nodes = buildDirectoryNodes(records.values())
    expect(nodes.get(target)).toMatchObject({announcementCount: 1, hasOverlayAdvert: true, url: undefined})
    expect(nodes.get(target)?.services).toHaveLength(5)
  })

  it("counts independent authors for the matching endpoint only", () => {
    const copy = makeEvent({pubkey: hex("b"), tags: [...base, ["service", "http", "80"], ["service", "ssh", "22"]]})
    const records = takeLatestAnnouncements([copy, makeEvent()])
    const services = [...buildDirectoryServices(records.values()).values()]
    expect(services.map((entry) => entry.announcementCount)).toEqual([2, 1])
    expect(services[0].canonicalAuthorPubkey).toBe(hex("a"))
    expect(services[1].canonicalAuthorPubkey).toBe(hex("b"))
    expect(services[1].announcementServices).toBe("http:80, ssh:22")
  })

  it("counts a signer once across listings and posts and recomputes freshness after expiry", () => {
    const records = new DirectoryRecords()
    const pubkey = getPublicKey(generateSecretKey())
    const targetNpub = npubFor(pubkey)
    const expiresAt = Math.floor(Date.now() / 1000) + 60
    records.apply(makeEvent({pubkey, targetNpub, created_at: 10}))
    const post = {kind: 1, content: "http://" + targetNpub + ".fips/", tags: []}
    records.apply({...makeEvent({pubkey, id: hex("2"), created_at: 30}), ...post})
    records.apply({...makeEvent({pubkey, id: hex("3"), created_at: 20}), ...post})
    records.apply({
      ...makeEvent({pubkey: hex("b"), id: hex("4"), created_at: 40}), ...post,
      tags: [["expiration", String(expiresAt)]],
    })

    const services = () => [...buildDirectoryServices(records.active.values()).values()]
    expect(services()).toMatchObject([{sourceCount: 2, lastSeenAt: 40, announcementCount: 1}])
    records.expire(expiresAt)
    expect(services()).toMatchObject([{sourceCount: 1, lastSeenAt: 30, announcementCount: 1}])
  })

  it("never creates a service or link from a transport or bare announcement", () => {
    const records = takeLatestAnnouncements([makeOverlayEvent(), makeEvent({tags: base})])
    expect(buildDirectoryServices(records.values()).size).toBe(0)
    expect(buildDirectoryNodes(records.values()).get(target)?.summary).not.toContain("http://")
  })

  it("replaces a changed target and remembers expired or withdrawn winners across cache loads", () => {
    const records = new DirectoryRecords()
    const old = makeEvent({tags: base})
    const newer = makeEvent({tags: [["d", "one"], ["npub", npubFor(hex("c"))]], created_at: 20})
    records.apply(old)
    records.apply(newer)
    expect([...buildDirectoryNodes(records.active.values()).keys()]).toEqual([npubFor(hex("c"))])
    records.apply(makeEvent({created_at: 30, tags: [...base, ["expiration", "0"]]}))
    expect(records.active.size).toBe(0)
    const loaded = new DirectoryRecords([], [...records.removed.values()])
    expect(loaded.apply(newer)).toBe(false)
    expect(loaded.active.size).toBe(0)
    expect(loaded.apply(makeEvent({created_at: 40, tags: base}))).toBe(true)
    loaded.apply(makeEvent({created_at: 50, tags: [["d", "one"]]}))
    expect(loaded.active.size).toBe(0)
  })
})
