import {describe, expect, it} from "vitest"
import {generateSecretKey, getPublicKey, nip19, type Event} from "nostr-tools"

import {signedServices} from "../test/adverts"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryRecords} from "./directoryRecords"
import {normalizeAnnouncementEvent} from "./normalize"

function hex(char: string) {
  return char.repeat(64)
}

function npubFor(pubkey: string) {
  return nip19.npubEncode(pubkey)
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
  it("ignores tagged directory announcements even if a later d matches an overlay filter", () => {
    const tags = [
      ["npub", npubFor(hex("a"))], ["alias", "Alpha Relay"],
      ["transport", "udp", "172.20.0.10", "2121"], ["service", "http", "80"],
    ]
    for (const address of [[], [["d", ""]], [["d", "catalog"]], [["d", "catalog"], ["d", "fips-overlay-v1"]]]) {
      const event = makeOverlayEvent({tags: [...address, ...tags]})
      expect(normalizeAnnouncementEvent(event)).toBeNull()
    }
  })

  it("turns a valid FIPS overlay advert into an overlay record", () => {
    const event = makeOverlayEvent()
    const record = normalizeAnnouncementEvent(event)

    expect(record).not.toBeNull()
    expect(record?.source).toBe("overlay")
    expect(record?.targetNpub).toBe(npubFor(event.pubkey))
    expect(record?.id).toBe(`37195:${event.pubkey}:fips-overlay-v1`)
    expect(record?.overlay?.endpoints).toHaveLength(3)
    expect(record?.overlay?.signalRelays).toEqual(["wss://relay.damus.io"])
    expect(record?.overlay?.stunServers).toEqual(["stun:stun.l.google.com:19302"])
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
  it("ignores legacy tags on a valid overlay and lists only its signer", () => {
    const event = makeOverlayEvent()
    event.tags.push(["npub", npubFor(hex("b"))], ["alias", "Legacy"], ["service", "http", "80"])
    const index = new DirectoryIndex()
    index.ingest(event)
    const target = npubFor(event.pubkey)
    expect(index.entries.size).toBe(1)
    const node = index.entries.get(target)
    expect(node?.kind).toBe("nodes")
    expect(index.search("Legacy")).toEqual([])
    expect(node?.url).toBeUndefined()
    expect(node?.badges).toEqual(["self-advert", "udp", "tor", "nat", "stun"])
    expect(node?.summary).toContain("Overlay endpoints: UDP 203.0.113.45:2121")
  })

  it("counts a signer once across owner services and posts and recomputes freshness after expiry", () => {
    const records = new DirectoryRecords()
    const key = generateSecretKey()
    const pubkey = getPublicKey(key)
    const target = npubFor(pubkey)
    const now = Math.floor(Date.now() / 1000)
    const owner = signedServices(key, now, [{name: "Library", protocol: "http", port: 80}])
    const post = {kind: 1, pubkey, sig: "", content: `http://${target}.fips/`, tags: []}
    records.apply(owner)
    records.apply({...post, id: hex("2"), created_at: now + 30})
    records.apply({...post, id: hex("3"), created_at: now + 20})
    records.apply({
      ...post, pubkey: hex("b"), id: hex("4"), created_at: now + 40,
      tags: [["expiration", String(now + 60)]],
    })

    const services = () => [...new DirectoryIndex([...records.active.values()]).entries.values()]
    expect(services()).toMatchObject([{sourceCount: 2, lastSeenAt: now + 40, ownerService: {eventId: owner.id}}])
    records.expire(now + 60)
    expect(services()).toMatchObject([{sourceCount: 1, lastSeenAt: now + 30, ownerService: {eventId: owner.id}}])
  })
})
