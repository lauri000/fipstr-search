import {getEventUID, getReplaceableIdentifier} from "applesauce-core/helpers/event"
import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import type {Event} from "nostr-tools/pure"
import * as nip19 from "nostr-tools/nip19"

import {admissible, canRecover, SERVICE_ID} from "./serviceAdvert"
import {isExitCandidate, EXIT_KIND} from "./exitAdvert"
import {
  isDirectoryAddress, isRecordNewer, MAX_ITEMS_PER_EVENT, normalizeAnnouncementEvent, normalizeCachedAnnouncementRecord,
} from "./normalize"
import {DISCOVERY_KIND, OVERLAY_ID, type AnnouncementRecord, type Revision} from "./types"
import {extractWebsiteUrls} from "./websiteUrls"

export const MAX_DIRECTORY_KEYS = 20_000
const MAX_EVENT_LENGTH = 32_768
const MAX_ADDRESS_LENGTH = 512

type OnChange = (id: string, previous?: AnnouncementRecord, next?: AnnouncementRecord) => void

// Bound work before parsing JSON, constructing index terms or decoding public keys.
export function withinEventLimits(event: Event) {
  if (event.tags.length > 256) return false
  let length = event.content.length
  for (const tag of event.tags) {
    if (tag.length > 64) return false
    for (const word of tag) length += word.length
  }
  return length <= MAX_EVENT_LENGTH
}

// Keep the winning revision after expiry or withdrawal. A late copy from a
// different relay must never restore a superseded listing.
export class DirectoryRecords {
  readonly active = new Map<string, AnnouncementRecord>()
  readonly removed = new Map<string, Revision>()
  private readonly onChange?: OnChange
  private next?: number

  constructor(cached: AnnouncementRecord[] = [], removed: Revision[] = [], onChange?: OnChange) {
    for (const revision of removed) {
      if (isDirectoryAddress(revision.id)) this.removed.set(revision.id, revision)
    }
    for (const item of cached) {
      const record = normalizeCachedAnnouncementRecord(item)
      if (!record) continue
      const marker = this.removed.get(record.id)
      const current = this.active.get(record.id) ?? marker
      if (!current || isRecordNewer(record, current)) this.write(record.id, record)
      if (item.id !== record.id) onChange?.(item.id)
      if (item.id !== record.id || marker) onChange?.(record.id)
    }
    this.onChange = onChange
    this.expire()
  }

  private get full() {
    return this.active.size + this.removed.size >= MAX_DIRECTORY_KEYS
  }

  apply(event: Event) {
    if (!Number.isSafeInteger(event.created_at) || event.created_at < 0) return false
    if (event.kind === 1) return withinEventLimits(event) && this.addPost(event)
    if (event.kind === EXIT_KIND) {
      if (!isExitCandidate(event, Math.floor(Date.now() / 1000))) return false
    } else if (event.kind === DISCOVERY_KIND) {
      // A relay can match a later d tag. Only the first one selects the address.
      // Ignore unrelated events before they can consume a revision slot.
      const identifier = getReplaceableIdentifier(event)
      if (identifier !== SERVICE_ID && identifier !== OVERLAY_ID) return false
      if (identifier === SERVICE_ID && !admissible(event)) return false
    } else return false

    const id = getEventUID(event)
    const current = this.active.get(id) ?? this.removed.get(id)
    const revision = {id, createdAt: event.created_at, eventId: event.id}
    if (current ? !isRecordNewer(revision, current) && !canRecover(revision, current)
      : this.full || id.length > MAX_ADDRESS_LENGTH) return false

    // A verified replacement still supersedes the older revision when its
    // payload is too large to index. Retain only the address, time and ID.
    const record = withinEventLimits(event) ? normalizeAnnouncementEvent(event) : null
    this.write(id, record ?? undefined, revision)
    return true
  }

  // A regular kind 1 note can mention multiple nodes. Retain the endpoints
  // and signed provenance without the surrounding text.
  private addPost(event: Event) {
    const expiresAt = getExpirationTimestamp(event)
    if (this.full || (expiresAt !== undefined && expiresAt <= Date.now() / 1000)) return false

    const posts = new Map<string, AnnouncementRecord>()
    for (const {npub, protocol, port, path} of extractWebsiteUrls(event.content).slice(0, MAX_ITEMS_PER_EVENT)) {
      const id = `1:${event.id}:${npub}`
      if (this.active.has(id)) continue
      let record = posts.get(id)
      if (!record) {
        record = {
          id, source: "post", authorNpub: nip19.npubEncode(event.pubkey), authorPubkey: event.pubkey,
          targetNpub: npub, eventId: event.id, createdAt: event.created_at, expiresAt,
          services: [],
        }
        posts.set(id, record)
      }
      record.services.push({name: protocol, protocol, port, path})
    }
    for (const [id, record] of posts) {
      if (this.full) break
      this.write(id, record)
    }
    return posts.size > 0
  }

  private write(id: string, next?: AnnouncementRecord, removed?: Revision) {
    const previous = this.active.get(id)
    if (previous?.expiresAt === this.next) this.next = undefined
    if (next) {
      this.active.set(id, next)
      this.removed.delete(id)
      if (this.next !== undefined && next.expiresAt !== undefined) this.next = Math.min(this.next, next.expiresAt)
    } else {
      this.active.delete(id)
      if (removed) this.removed.set(id, removed)
    }
    this.onChange?.(id, previous, next)
  }

  expire(now = Date.now() / 1000) {
    if (this.nextExpiration() > now) return false
    for (const {id, createdAt, eventId, expiresAt, source} of this.active.values()) {
      if (expiresAt !== undefined && expiresAt <= now) {
        this.write(id, undefined, source === "post" ? undefined : {id, createdAt, eventId})
      }
    }
    return true
  }

  nextExpiration() {
    if (this.next === undefined) {
      this.next = Infinity
      for (const record of this.active.values()) this.next = Math.min(this.next, record.expiresAt ?? Infinity)
    }
    return this.next
  }
}
