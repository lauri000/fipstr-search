import {getEventUID} from "applesauce-core/helpers/event"
import {verifyEvent, type Event} from "nostr-tools/pure"
import * as nip19 from "nostr-tools/nip19"
import {DISCOVERY_KIND, type AnnouncementRecord, type DiscoveryService, type Revision} from "./types"

export const SERVICE_ID = "fips-services-v1"
const encoder = new TextEncoder()
const forbidden = /[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069\ufeff]/u
const web = new Set(["http", "https", "ws", "wss"])

export function isServiceAddress(id: string) {
  return /^37195:[a-f0-9]{64}:fips-services-v1$/.test(id)
}

export function canRecover(next: Revision, current: Revision) {
  return current.revalidate && isServiceAddress(next.id) && current.id === next.id
    && current.createdAt === next.createdAt && current.eventId === next.eventId
}

export function admissible(event: Event) {
  const {kind, pubkey, id, created_at, tags, content, sig} = event
  // Do not trust a cached verification symbol copied from another object.
  return kind === DISCOVERY_KIND && Number.isSafeInteger(created_at) && created_at >= 0
    && created_at <= Math.floor(Date.now() / 1000) + 600
    && /^[a-f0-9]{64}$/.test(id) && /^[a-f0-9]{128}$/.test(sig)
    && verifyEvent({kind, pubkey, id, created_at, tags, content, sig})
}

function plain(value: unknown, limit: number): value is string {
  return typeof value === "string" && value !== "" && value.trim() === value
    && !forbidden.test(value) && Array.from(value).length <= limit
}

function suffix(value: unknown): value is string {
  return typeof value === "string" && encoder.encode(value).length <= 2048 && /^\/(?!\/)/.test(value)
    && !forbidden.test(value) && !/[\\\s]|%(?![\da-f]{2})/i.test(value)
    && !value.split(/[?#]/, 1)[0].split("/").some(part => /^(?:\.|%2e){1,2}$/i.test(part))
}

// JSON.parse checks the grammar but discards earlier properties. Scan only
// validated JSON tokens. Decode escapes before comparing each object's keys.
function uniqueKeys(raw: string) {
  const stack: Set<string>[] = []
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    const token = match[0]
    if (token === "{") stack.push(new Set())
    else if (token === "}") stack.pop()
    else if (match[1]) {
      const key = JSON.parse(token.slice(0, -match[1].length))
      const keys = stack[stack.length - 1]
      if (keys.has(key)) return false
      keys.add(key)
      // A port is an integer token. Reject decimals that JS rounds to an integer.
      if (key === "port" && !/^\s*\d+\s*[,}]/.test(raw.slice(match.index! + token.length))) return false
    }
  }
  return true
}

function object(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key))
}

function parseContent(raw: string) {
  if (encoder.encode(raw).length > 16384) return
  const list: unknown = JSON.parse(raw)
  if (!object(list, ["identifier", "version", "services"]) || !uniqueKeys(raw)
    || list.identifier !== SERVICE_ID || list.version !== 1 || !Array.isArray(list.services)
    || list.services.length > 32) return
  const services: DiscoveryService[] = []
  const keys = new Set<string>()
  for (const item of list.services) {
    if (!object(item, ["name", "description", "protocol", "port", "path"])) return
    const {name, description, protocol, port, path} = item
    if (!plain(name, 80) || (description !== undefined && !plain(description, 280))
      || typeof protocol !== "string" || !/^[a-z][a-z0-9+.-]{0,31}$/.test(protocol)
      || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
      || (path !== undefined && !suffix(path))) return
    const key = JSON.stringify([protocol, port, path ?? (web.has(protocol) ? "/" : "")])
    if (keys.has(key)) return
    keys.add(key)
    services.push({name, description, protocol, port: String(port), path})
  }
  return services
}

// DirectoryRecords verifies the original bytes before comparing revisions.
// A null result on a winning revision is a removal, even on malformed JSON.
export function serviceAdvert(event: Event, now: number): AnnouncementRecord | null {
  function one(name: string) {
    const tags = event.tags.filter(tag => tag[0] === name)
    return tags.length === 1 && tags[0].length === 2 ? tags[0][1] : undefined
  }
  const expiry = one("expiration")
  if (one("d") !== SERVICE_ID || one("protocol") !== SERVICE_ID || one("version") !== "1"
    || event.tags.some(([key]) => ["npub", "alias", "transport", "service"].includes(key))
    || !expiry || !/^\d+$/.test(expiry)) return null
  const expiresAt = Number(expiry)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= event.created_at
    || expiresAt > event.created_at + 86400 || expiresAt <= now) return null
  try {
    const services = parseContent(event.content)
    if (!services?.length) return null
    const npub = nip19.npubEncode(event.pubkey)
    return {
      id: getEventUID(event), source: "owner", discriminator: SERVICE_ID, services, expiresAt,
      targetNpub: npub, authorNpub: npub, authorPubkey: event.pubkey,
      eventId: event.id, createdAt: event.created_at,
    }
  } catch {
    return null
  }
}
