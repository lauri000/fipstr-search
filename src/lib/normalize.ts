import {nip19, type Event} from "nostr-tools"

import {EXIT_KIND, parseExitAdvert, type ExitAdvert} from "./exitAdvert"
import {
  DISCOVERY_KIND,
  type AnnouncementRecord,
  type DirectoryEntry,
  type DiscoveryService,
  type DiscoveryTransport,
  type OverlayAdvertRecord,
  type OverlayEndpoint,
  type ResultKind,
  type SearchDocument,
} from "./types"

const FIPS_OVERLAY_IDENTIFIER = "fips-overlay-v1"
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

function parseTaggedNpub(tags: string[][]) {
  const npub = pickTagValue(tags, "npub")

  if (!npub) {
    return undefined
  }

  try {
    const decoded = nip19.decode(npub)
    return decoded.type === "npub" && decoded.data.length === 64 ? nip19.npubEncode(decoded.data) : undefined
  } catch {
    return undefined
  }
}

function parseTransports(tags: string[][]): DiscoveryTransport[] {
  return tags
    .filter((tag) => tag[0] === "transport" && tag.length >= 4)
    .map(([, protocol, addr, port]) => ({
      protocol: protocol.trim(),
      addr: addr.trim(),
      port: port.trim(),
    }))
    .filter((transport) => transport.protocol && transport.addr && transport.port)
}

const DEFAULT_PORTS = new Map([["http", "80"], ["https", "443"], ["ws", "80"], ["wss", "443"]])

function parseServices(tags: string[][]): DiscoveryService[] {
  const services: DiscoveryService[] = []
  for (const [tag, label, third, fourth, fifth] of tags) {
    if (tag !== "service" || !label?.trim() || !third) continue

    // Legacy tags have just a name and port. A protocol may be the name
    // itself or a separate field. A port alone never implies a protocol.
    const name = label.trim()
    const portFirst = /^\d+$/.test(third.trim())
    const port = (portFirst ? third : fourth)?.trim()
    if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) continue

    const extra = (portFirst ? fourth : third)?.trim()
    const hasProtocol = extra && !extra.startsWith("/")
    const protocol = hasProtocol ? extra.toLowerCase() : name.toLowerCase()
    const path = (hasProtocol ? fifth : extra)?.trim()
    if (path && (!path.startsWith("/") || /[\\\s\p{Cc}]/u.test(path))) continue

    services.push({
      name,
      protocol: hasProtocol || DEFAULT_PORTS.has(protocol) ? protocol : undefined,
      port: String(Number(port)),
      path: path || undefined,
    })
  }
  return services
}

export function parseExpiration(tags: string[][]) {
  const value = pickTagValue(tags, "expiration")
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
}

function isExpired(expiresAt: number | undefined, currentSecs = nowSecs()) {
  return typeof expiresAt === "number" && expiresAt <= currentSecs
}

function parseStringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseOverlayEndpoints(value: unknown): OverlayEndpoint[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value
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
    const label = protocol && protocol !== name.toLowerCase() ? `${name} (${protocol})` : name
    return `${label}${port ? `:${port}` : ""}${path ?? ""}`
  }).join(", ")
}

function formatTransports(transports: DiscoveryTransport[]) {
  return transports.map((transport) => `${transport.protocol} ${transport.addr}:${transport.port}`).join(", ")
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

function collectOverlayCapabilities(overlay?: OverlayAdvertRecord) {
  if (!overlay) {
    return []
  }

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

function buildSummary(
  services: DiscoveryService[],
  transports: DiscoveryTransport[],
) {
  const details = [
    services.length > 0 ? `Services: ${formatServices(services)}` : undefined,
    transports.length > 0 ? `Transports: ${formatTransports(transports)}` : undefined,
  ].filter(Boolean)

  if (details.length > 0) {
    return details.join(" · ")
  }

  return "Directory announcement"
}

function buildBadges(hasAnnouncement: boolean, overlay?: OverlayAdvertRecord) {
  return [
    hasAnnouncement ? "announcement" : undefined,
    overlay ? "self-advert" : undefined,
    ...collectOverlayCapabilities(overlay),
  ].filter((badge): badge is string => Boolean(badge))
}

export function announcementKey(authorPubkey: string, discriminator: string, kind = DISCOVERY_KIND) {
  return `${kind}:${authorPubkey}:${discriminator}`
}

export function identifier(tags: string[][]) {
  return tags.find(([tag]) => tag === "d")?.[1] ?? ""
}

export function isRecordNewer(
  candidate: Pick<AnnouncementRecord, "createdAt" | "eventId">,
  current: Pick<AnnouncementRecord, "createdAt" | "eventId">,
) {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt
  }

  return candidate.eventId.localeCompare(current.eventId) < 0
}

function normalizeTaggedAnnouncementEvent(event: Event): AnnouncementRecord | null {
  const targetNpub = parseTaggedNpub(event.tags)

  if (!targetNpub) {
    return null
  }

  const authorNpub = nip19.npubEncode(event.pubkey)
  const discriminator = identifier(event.tags)
  const alias = pickTagValue(event.tags, "alias")
  const services = parseServices(event.tags)
  const transports = parseTransports(event.tags)
  const summary = buildSummary(services, transports)

  return {
    id: announcementKey(event.pubkey, discriminator),
    source: "announcement",
    authorPubkey: event.pubkey,
    authorNpub,
    targetNpub,
    eventId: event.id,
    createdAt: event.created_at,
    discriminator,
    alias,
    content: event.content,
    summary,
    transports,
    services,
    tags: event.tags.map((tag) => [...tag]),
    expiresAt: parseExpiration(event.tags),
  }
}

function normalizeOverlayAdvertEvent(event: Event, currentSecs = nowSecs()): AnnouncementRecord | null {
  const discriminator = identifier(event.tags)

  if (discriminator !== FIPS_OVERLAY_IDENTIFIER) {
    return null
  }

  const expiresAt = parseExpiration(event.tags)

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

  if (advert.identifier !== FIPS_OVERLAY_IDENTIFIER || advert.version !== FIPS_OVERLAY_VERSION) {
    return null
  }

  const endpoints = parseOverlayEndpoints(advert.endpoints)

  if (endpoints.length === 0) {
    return null
  }

  const authorNpub = nip19.npubEncode(event.pubkey)
  const overlay: OverlayAdvertRecord = {
    protocol: pickTagValue(event.tags, "protocol") ?? FIPS_OVERLAY_IDENTIFIER,
    version: pickTagValue(event.tags, "version") ?? String(FIPS_OVERLAY_VERSION),
    endpoints,
    signalRelays: parseStringArray(advert.signalRelays),
    stunServers: parseStringArray(advert.stunServers),
    expiresAt,
  }

  return {
    id: announcementKey(event.pubkey, discriminator),
    source: "overlay",
    authorPubkey: event.pubkey,
    authorNpub,
    targetNpub: authorNpub,
    eventId: event.id,
    createdAt: event.created_at,
    discriminator,
    content: event.content,
    summary: buildOverlaySummary(overlay),
    transports: [],
    services: [],
    tags: event.tags.map((tag) => [...tag]),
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
      id: announcementKey(event.pubkey, "fips-exit", event.kind),
      source: "exit",
      authorNpub,
      authorPubkey: event.pubkey,
      targetNpub: authorNpub,
      eventId: event.id,
      createdAt: event.created_at,
      discriminator: "fips-exit",
      alias: exit.name || "FIPS exit",
      summary: exit.about,
      content: "",
      services: [],
      transports: [],
      tags: [],
      expiresAt: exit.expiresAt,
      exit,
    }
  }

  if (event.kind !== DISCOVERY_KIND) {
    return null
  }

  if (identifier(event.tags) === FIPS_OVERLAY_IDENTIFIER) return normalizeOverlayAdvertEvent(event, currentSecs)
  if (isExpired(parseExpiration(event.tags), currentSecs)) return null
  return normalizeTaggedAnnouncementEvent(event)
}

// Re-key pre-tab Dexie records from their original tags. Ignore the synthetic
// HTTP URL and summary saved by older clients.
export function normalizeCachedAnnouncementRecord(record: AnnouncementRecord): AnnouncementRecord {
  if (record.source === "exit") return record
  const tags = record.tags ?? []
  const discriminator = tags.some(([key]) => key === "d") ? identifier(tags) : record.discriminator ?? ""
  return {
    ...record,
    source: record.source ?? "announcement",
    id: announcementKey(record.authorPubkey, discriminator),
    services: tags.some(([key]) => key === "service") ? parseServices(tags) : record.services ?? [],
    transports: record.transports ?? [],
    tags,
    expiresAt: record.expiresAt ?? record.overlay?.expiresAt ?? parseExpiration(tags),
  }
}

function chooseCanonicalAnnouncement(announcements: AnnouncementRecord[]) {
  if (announcements.length === 0) {
    return undefined
  }

  const selfAnnouncements = announcements.filter((announcement) => announcement.authorNpub === announcement.targetNpub)
  const candidates = selfAnnouncements.length > 0 ? selfAnnouncements : announcements

  return candidates.reduce<AnnouncementRecord | undefined>((current, candidate) => {
    if (!current) {
      return candidate
    }

    return isRecordNewer(candidate, current) ? candidate : current
  }, undefined)
}

function serviceKey(npub: string, service: DiscoveryService) {
  const {name, protocol, port, path} = service
  const effectivePort = port ? String(Number(port)) : DEFAULT_PORTS.get(protocol ?? "") || ""
  return JSON.stringify([npub, protocol ?? name.toLowerCase(), effectivePort, path || "/"])
}

function endpoint(npub: string, service: DiscoveryService) {
  const {protocol, port, path} = service
  if (!protocol || !DEFAULT_PORTS.has(protocol)) return undefined
  return `${protocol}://${npub}.fips${port ? `:${port}` : ""}${path || "/"}`
}

function uniqueServices(npub: string, records: AnnouncementRecord[]) {
  const unique = new Map<string, DiscoveryService>()
  for (const record of records) {
    for (const item of record.services) unique.set(serviceKey(npub, item), item)
  }
  return [...unique.values()]
}

function buildEntry(
  kind: ResultKind,
  id: string,
  records: AnnouncementRecord[],
  endpoints?: Map<string, DiscoveryService>,
): DirectoryEntry {
  const human = records.filter((record) => record.source === "announcement")
  const posts = records.filter((record) => record.source === "post")
  const canonical = chooseCanonicalAnnouncement(human) ?? chooseCanonicalAnnouncement(posts) ?? records[0]
  const npub = canonical.targetNpub
  const overlay = records.find((record) => record.source === "overlay")?.overlay
  const announcerPubkeys = [...new Set(human.map((record) => record.authorPubkey))].sort()
  const hasAnnouncement = human.length > 0
  const postSources = posts.map(({eventId, authorPubkey, authorNpub, createdAt}) => ({
    eventId, authorPubkey, createdAt, owner: authorNpub === npub,
  })).sort((a, b) => b.createdAt - a.createdAt || a.eventId.localeCompare(b.eventId))
  const badges = buildBadges(hasAnnouncement, overlay)
  if (postSources.some((post) => post.owner)) badges.push("owner-signed post")
  if (postSources.some((post) => !post.owner)) badges.push("community mention")
  if (endpoints && human.some((record) => record.authorNpub === npub)) badges.push("owner-signed announcement")
  let service = endpoints?.get(canonical.id)
  // Group implicit and explicit defaults together, but retain an advertised port.
  if (service && !service.port && endpoints) {
    service = [...endpoints.values()].find((item) => item.port) ?? service
  }
  const services = service ? [service] : uniqueServices(npub, human)
  const summary = [
    hasAnnouncement ? buildSummary(services, canonical.transports) : undefined,
    overlay ? buildOverlaySummary(overlay) : undefined,
  ].filter(Boolean).join(" · ")

  // One author can both announce a service and mention it in many notes.
  // Count that key once, and use signed event times instead of relay arrival order.
  const sourceCount = new Set(records.map((record) => record.authorPubkey)).size
  const lastSeenAt = records.reduce((latest, record) => Math.max(latest, record.createdAt), 0)

  return {
    id,
    kind,
    sourceCount,
    lastSeenAt,
    npub,
    alias: canonical.alias ?? (posts.length ? `${service?.protocol?.toUpperCase()} service` : undefined),
    summary,
    transports: canonical.transports,
    services,
    tags: canonical.tags,
    content: canonical.content,
    url: service && endpoint(npub, service),
    announcementCount: announcerPubkeys.length,
    announcerPubkeys,
    canonicalAnnouncementId: canonical.id,
    canonicalEventId: canonical.eventId,
    canonicalAuthorPubkey: canonical.authorPubkey,
    hasAnnouncement,
    hasOverlayAdvert: Boolean(overlay),
    canReannounce: hasAnnouncement,
    announcementServices: hasAnnouncement && (canonical.services.length > 1 || canonical.services.length !== services.length)
      ? formatServices(canonical.services) || "No services"
      : undefined,
    badges,
    postSources: postSources.length ? postSources : undefined,
    overlay,
  }
}

export function buildDirectoryNodes(announcements: Iterable<AnnouncementRecord>) {
  const groups = new Map<string, AnnouncementRecord[]>()
  for (const record of announcements) {
    if (isExpired(record.expiresAt)) continue
    if (record.source !== "announcement" && record.source !== "overlay") continue
    const group = groups.get(record.targetNpub) ?? []
    group.push(record)
    groups.set(record.targetNpub, group)
  }

  const nodes = new Map<string, DirectoryEntry>()
  for (const [npub, records] of groups) nodes.set(npub, buildEntry("nodes", npub, records))
  return nodes
}

function exitBadges(exit: ExitAdvert) {
  const badges = ["exit", exit.access]
  if (exit.country) badges.push(exit.country)
  if (exit.uplinkMbit) badges.push(`${exit.uplinkMbit} Mbit/s`)
  if (exit.upPermille !== undefined) badges.push(`${exit.upPermille / 10}% uptime`)
  if (exit.priceMsatPerGb) badges.push(`${exit.priceMsatPerGb} msat/GB`)
  return badges
}

export function buildDirectoryServices(announcements: Iterable<AnnouncementRecord>) {
  const services = new Map<string, DirectoryEntry>()
  const groups = new Map<string, {records: AnnouncementRecord[]; endpoints: Map<string, DiscoveryService>}>()
  for (const record of announcements) {
    if (isExpired(record.expiresAt)) continue
    if (record.exit) {
      services.set(record.id, {
        ...buildEntry("exits", record.id, [record]),
        exit: record.exit,
        summary: record.exit.about,
        badges: exitBadges(record.exit),
      })
      continue
    }
    for (const service of record.services) {
      const key = serviceKey(record.targetNpub, service)
      let group = groups.get(key)
      if (!group) {
        group = {records: [], endpoints: new Map()}
        groups.set(key, group)
      }
      if (!group.endpoints.has(record.id)) group.records.push(record)
      if (!group.endpoints.get(record.id)?.port) group.endpoints.set(record.id, service)
    }
  }

  for (const [key, {records, endpoints}] of groups) {
    services.set(key, buildEntry("services", key, records, endpoints))
  }
  return services
}

export function getNodeTitle(node: DirectoryEntry) {
  return node.alias ?? node.npub
}

export function toSearchDocument(node: DirectoryEntry): SearchDocument {
  const overlayEndpoints = node.overlay ? formatOverlayEndpoints(node.overlay.endpoints) : ""
  const overlayRelays = node.overlay ? [...node.overlay.signalRelays, ...node.overlay.stunServers].join(" ") : ""
  const capabilities = node.badges.join(" ")
  const protocol = node.overlay ? `${node.overlay.protocol} version ${node.overlay.version}` : ""

  return {
    id: node.id,
    kind: node.kind,
    sourceCount: node.sourceCount,
    lastSeenAt: node.lastSeenAt,
    title: getNodeTitle(node),
    alias: node.alias ?? "",
    summary: node.summary,
    services: formatServices(node.services),
    transports: formatTransports(node.transports),
    npub: node.npub,
    host: `${node.npub}.fips`,
    url: node.kind === "services" ? node.url : undefined,
    announcementCount: node.announcementCount,
    exit: node.exit,
    overlayEndpoints,
    overlayRelays,
    capabilities,
    protocol: protocol || node.services.map((service) => service.protocol).join(" "),
    canReannounce: node.canReannounce,
    announcementServices: node.announcementServices,
    postSources: node.postSources,
    badges: [...node.badges],
  }
}
