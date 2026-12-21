import {createReplaceableAddress, getEventUID, getReplaceableIdentifier} from "applesauce-core/helpers/event"
import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import type {Event} from "nostr-tools/pure"
import * as nip19 from "nostr-tools/nip19"

import {SERVICE_ID, serviceAdvert} from "./serviceAdvert"
import {EXIT_KIND, parseExitAdvert, type ExitAdvert} from "./exitAdvert"
import {
  DISCOVERY_KIND,
  OVERLAY_ID,
  type AnnouncementRecord,
  type DirectoryEntry,
  type DiscoveryService,
  type OverlayAdvertRecord,
  type OverlayEndpoint,
  type PostSource,
  type SearchDocument,
} from "./types"

export const MAX_ITEMS_PER_EVENT = 32
const FIPS_OVERLAY_VERSION = 1
const OVERLAY_TRANSPORTS = new Set(["udp", "tcp", "tor"])

function nowSecs() {
  return Math.floor(Date.now() / 1000)
}

function pickTagValue(tags: string[][], name: string) {
  const tag = tags.find(([tagName]) => tagName === name)
  const value = tag?.[1]

  if (typeof value !== "string") {
    return undefined
  }

  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const DEFAULT_PORTS = new Map([["http", "80"], ["https", "443"], ["ws", "80"], ["wss", "443"]])

function isExpired(expiresAt: number | undefined, currentSecs = nowSecs()) {
  return typeof expiresAt === "number" && expiresAt <= currentSecs
}

function parseStringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .slice(0, MAX_ITEMS_PER_EVENT)
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseOverlayEndpoints(value: unknown): OverlayEndpoint[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .slice(0, MAX_ITEMS_PER_EVENT)
    .map((item) => {
      if (!item || typeof item !== "object") {
        return undefined
      }

      const record = item as Record<string, unknown>
      const transport = typeof record.transport === "string" ? record.transport.trim().toLowerCase() : ""
      const addr = typeof record.addr === "string" ? record.addr.trim() : ""

      if (!OVERLAY_TRANSPORTS.has(transport) || !addr) {
        return undefined
      }

      return {transport, addr}
    })
    .filter((endpoint): endpoint is OverlayEndpoint => Boolean(endpoint))
}

function formatServices(services: DiscoveryService[]) {
  return services.map(({name, protocol, port, path}) => {
    const label = protocol !== name.toLowerCase() ? `${name} (${protocol})` : name
    return `${label}${port ? `:${port}` : ""}${path ?? ""}`
  }).join(", ")
}

function formatOverlayEndpoint(endpoint: OverlayEndpoint) {
  const transport = endpoint.transport.toUpperCase()

  if (endpoint.transport === "udp" && endpoint.addr.toLowerCase() === "nat") {
    return "UDP NAT"
  }

  return `${transport} ${endpoint.addr}`
}

function formatOverlayEndpoints(endpoints: OverlayEndpoint[]) {
  return endpoints.map(formatOverlayEndpoint).join(" · ")
}

function collectOverlayCapabilities(overlay: OverlayAdvertRecord) {
  const capabilities = new Set<string>()

  for (const endpoint of overlay.endpoints) {
    capabilities.add(endpoint.transport)

    if (endpoint.addr.toLowerCase() === "nat") {
      capabilities.add("nat")
    }
  }

  if (overlay.stunServers.length > 0) {
    capabilities.add("stun")
  }

  return ["udp", "tcp", "tor", "nat", "stun"].filter((capability) => capabilities.has(capability))
}

function buildOverlaySummary(overlay: OverlayAdvertRecord) {
  return `Overlay endpoints: ${formatOverlayEndpoints(overlay.endpoints)}`
}

// Only addresses still read by the directory need replay protection.
export function isDirectoryAddress(id: string) {
  const [kind, pubkey, identifier, extra] = id.split(":", 4)
  if (extra !== undefined || !/^[0-9a-f]{64}$/.test(pubkey)) return false
  if (kind === String(EXIT_KIND)) return identifier === "fips-exit"
  return kind === String(DISCOVERY_KIND) && (identifier === OVERLAY_ID || identifier === SERVICE_ID)
}

export function isRecordNewer(
  candidate: Pick<AnnouncementRecord, "createdAt" | "eventId">,
  current: Pick<AnnouncementRecord, "createdAt" | "eventId">,
) {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt
  }

  return candidate.eventId < current.eventId
}

function normalizeOverlayAdvertEvent(event: Event, currentSecs = nowSecs()): AnnouncementRecord | null {
  const discriminator = getReplaceableIdentifier(event)

  if (discriminator !== OVERLAY_ID) {
    return null
  }

  const expiresAt = getExpirationTimestamp(event)

  if (isExpired(expiresAt, currentSecs)) {
    return null
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(event.content)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== "object") {
    return null
  }

  const advert = parsed as Record<string, unknown>

  if (advert.identifier !== OVERLAY_ID || advert.version !== FIPS_OVERLAY_VERSION) {
    return null
  }

  const endpoints = parseOverlayEndpoints(advert.endpoints)

  if (endpoints.length === 0) {
    return null
  }

  const authorNpub = nip19.npubEncode(event.pubkey)
  const overlay: OverlayAdvertRecord = {
    protocol: pickTagValue(event.tags, "protocol") ?? OVERLAY_ID,
    version: pickTagValue(event.tags, "version") ?? String(FIPS_OVERLAY_VERSION),
    endpoints,
    signalRelays: parseStringArray(advert.signalRelays),
    stunServers: parseStringArray(advert.stunServers),
    expiresAt,
  }

  return {
    id: getEventUID(event),
    source: "overlay",
    authorPubkey: event.pubkey,
    authorNpub,
    targetNpub: authorNpub,
    eventId: event.id,
    createdAt: event.created_at,
    discriminator,
    services: [],
    expiresAt,
    overlay,
  }
}

export function normalizeAnnouncementEvent(event: Event, currentSecs = nowSecs()): AnnouncementRecord | null {
  if (event.kind === EXIT_KIND) {
    const exit = parseExitAdvert(event, currentSecs)
    if (!exit) return null
    const authorNpub = nip19.npubEncode(event.pubkey)
    return {
      id: getEventUID(event),
      source: "exit",
      authorNpub,
      authorPubkey: event.pubkey,
      targetNpub: authorNpub,
      eventId: event.id,
      createdAt: event.created_at,
      discriminator: "fips-exit",
      alias: exit.name || "FIPS exit",
      services: [],
      expiresAt: exit.expiresAt,
      exit,
    }
  }

  if (event.kind !== DISCOVERY_KIND) {
    return null
  }

  if (getReplaceableIdentifier(event) === SERVICE_ID) return serviceAdvert(event, currentSecs)
  return normalizeOverlayAdvertEvent(event, currentSecs)
}

// Earlier caches keyed overlays by target and kept expiry in the overlay itself.
// A retired record can still arrive from a tab running an older build.
export function normalizeCachedAnnouncementRecord(record: AnnouncementRecord): AnnouncementRecord | null {
  if (record.source === "exit" || record.source === "post" || record.source === "owner") return record
  if (record.source !== "overlay" || !record.overlay) return null
  return {
    ...record,
    id: createReplaceableAddress(DISCOVERY_KIND, record.authorPubkey, OVERLAY_ID),
    expiresAt: record.expiresAt ?? record.overlay.expiresAt,
  }
}

function serviceKey(npub: string, service: DiscoveryService) {
  const {protocol, port, path} = service
  const effectivePort = port ? String(Number(port)) : DEFAULT_PORTS.get(protocol)
  const suffix = path ?? (DEFAULT_PORTS.has(protocol) ? "/" : "")
  return JSON.stringify([npub, protocol, effectivePort, suffix])
}

function endpoint(npub: string, service: DiscoveryService) {
  const {protocol, port, path} = service
  if (!DEFAULT_PORTS.has(protocol)) return undefined
  const value = `${protocol}://${npub}.fips${port ? `:${port}` : ""}${path || "/"}`
  try {
    const url = new URL(value)
    const effective = url.port || DEFAULT_PORTS.get(protocol)
    if (url.protocol === protocol + ":" && url.hostname === npub + ".fips"
      && effective === (port || DEFAULT_PORTS.get(protocol)) && !url.username && !url.password) return value
  } catch {
    return undefined
  }
}

function exitBadges(exit: ExitAdvert) {
  const badges = ["exit", exit.access]
  if (exit.country) badges.push(exit.country)
  if (exit.uplinkMbit) badges.push(`${exit.uplinkMbit} Mbit/s`)
  if (exit.upPermille !== undefined) badges.push(`${exit.upPermille / 10}% uptime`)
  if (exit.priceMsatPerGb) badges.push(`${exit.priceMsatPerGb} msat/GB`)
  return badges
}

// Each listing points to the original records. An endpoint exists only on a service.
export type ListingSources = Map<AnnouncementRecord, DiscoveryService | undefined>

export function listingsFor(record: AnnouncementRecord) {
  const listings = new Map<string, DiscoveryService | undefined>()
  if (record.source === "exit") listings.set(record.id, undefined)
  if (record.source === "overlay") listings.set(record.targetNpub, undefined)
  if (record.source === "owner" || record.source === "post") {
    for (const service of record.services) {
      const key = serviceKey(record.targetNpub, service)
      if (!listings.get(key)?.port) listings.set(key, service)
    }
  }
  return listings
}

export function buildListing(id: string, sources: ListingSources): DirectoryEntry {
  const records = [...sources.keys()]
  const {targetNpub: npub, overlay, exit, alias, createdAt} = records[0]
  // An exit or overlay has just one signer. Only services can have multiple sources.
  if (exit) {
    return {
      id, kind: "exits", npub, alias, exit, summary: exit.about, badges: exitBadges(exit),
      services: [], sourceCount: 1, lastSeenAt: createdAt,
    }
  }
  if (overlay) {
    return {
      id, kind: "nodes", npub, overlay, summary: buildOverlaySummary(overlay),
      badges: ["self-advert", ...collectOverlayCapabilities(overlay)],
      services: [], sourceCount: 1, lastSeenAt: createdAt,
    }
  }

  const owner = records.find(record => record.source === "owner")
  const advertised = owner && sources.get(owner)
  const authors = new Set<string>()
  const postSources: PostSource[] = []
  let mentioned: DiscoveryService | undefined
  for (const [record, item] of sources) {
    if (record.source !== "post") continue
    // Prefer explicit ports only when a post actually included one.
    if (!mentioned?.port) mentioned = item
    const {eventId, authorPubkey, authorNpub, createdAt} = record
    authors.add(authorPubkey)
    postSources.push({eventId, authorPubkey, createdAt, owner: authorNpub === npub})
  }
  postSources.sort((a, b) => b.createdAt - a.createdAt || a.eventId.localeCompare(b.eventId))
  const service = advertised ?? mentioned!
  const badges = []
  if (postSources.some(post => post.owner)) badges.push("owner-signed post")
  if (postSources.some(post => !post.owner)) badges.push("community mention")
  const lastPostAt = postSources[0]?.createdAt ?? 0
  const mention = advertised && mentioned ? {
    url: endpoint(npub, mentioned), services: formatServices([mentioned]),
    sourceCount: authors.size, lastSeenAt: lastPostAt,
  } : undefined
  if (owner) authors.add(owner.authorPubkey)

  return {
    id, kind: "services", npub,
    alias: advertised?.name ?? `${service.protocol.toUpperCase()} service`,
    summary: advertised?.description ?? "",
    services: [service],
    url: endpoint(npub, service),
    mention,
    ownerService: owner && advertised ? {
      ...advertised, signer: owner.authorPubkey, eventId: owner.eventId,
      createdAt: owner.createdAt, expiresAt: owner.expiresAt!,
    } : undefined,
    postSources: postSources.length ? postSources : undefined,
    badges,
    sourceCount: authors.size,
    lastSeenAt: Math.max(lastPostAt, owner?.createdAt ?? 0),
  }
}

export function toSearchDocument(node: DirectoryEntry): SearchDocument {
  const overlayEndpoints = node.overlay ? formatOverlayEndpoints(node.overlay.endpoints) : ""
  const overlayRelays = node.overlay ? [...node.overlay.signalRelays, ...node.overlay.stunServers].join(" ") : ""
  const capabilities = node.badges.join(" ")
  const protocol = node.overlay ? `${node.overlay.protocol} version ${node.overlay.version}` : ""
  const url = node.kind === "services" ? node.url : undefined

  return {
    id: node.id,
    kind: node.kind,
    sourceCount: node.sourceCount,
    lastSeenAt: node.lastSeenAt,
    title: node.alias ?? node.npub,
    alias: node.alias ?? "",
    summary: node.summary,
    services: formatServices(node.services),
    npub: node.npub,
    host: `${node.npub}.fips`,
    url,
    // The services field already indexes the advert's explicit port for All.
    indexedUrl: node.mention ? node.mention.url : url,
    exit: node.exit,
    overlayEndpoints,
    overlayRelays,
    capabilities,
    protocol: protocol || node.services.map((service) => service.protocol).join(" "),
    ownerService: node.ownerService,
    mention: node.mention,
    postSources: node.postSources,
    badges: [...node.badges],
  }
}
