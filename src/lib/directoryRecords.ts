import {nip19, type Event} from "nostr-tools"

import {announcementKey, identifier, isRecordNewer, normalizeAnnouncementEvent, normalizeCachedAnnouncementRecord, parseExpiration} from "./normalize"
import {extractWebsiteUrls} from "./websiteUrls"
import {DISCOVERY_KIND, type AnnouncementRecord, type Revision} from "./types"
import {isExitCandidate, EXIT_KIND} from "./exitAdvert"

// The revision of an expired or withdrawn addressable event still wins
// over older copies returned by another relay. Keep only its ordering data.
export class DirectoryRecords {
  readonly active = new Map<string, AnnouncementRecord>()
  readonly removed = new Map<string, Revision>()

  constructor(cached: AnnouncementRecord[] = [], removed: Revision[] = []) {
    for (const revision of removed) this.removed.set(revision.id, revision)
    for (const item of cached) {
      const record = item.source === "post" ? item : normalizeCachedAnnouncementRecord(item)
      this.replace(record, record)
    }
    this.expire()
  }

  apply(event: Event) {
    if (event.kind === EXIT_KIND) {
      if (!isExitCandidate(event, Math.floor(Date.now() / 1000))) return false
    } else if (event.kind !== DISCOVERY_KIND) return false
    const id = announcementKey(event.pubkey, identifier(event.tags), event.kind)
    const revision = {id, createdAt: event.created_at, eventId: event.id}
    return this.replace(revision, normalizeAnnouncementEvent(event))
  }

  // A regular kind 1 note can mention multiple nodes. Keep only the
  // endpoints and signed provenance, never the surrounding post text.
  addPost(event: Event) {
    if (event.kind !== 1) return false
    const expiresAt = parseExpiration(event.tags)
    if (expiresAt !== undefined && expiresAt <= Date.now() / 1000) return false

    const posts = new Map<string, AnnouncementRecord>()
    for (const {npub, protocol, port, path} of extractWebsiteUrls(event.content)) {
      const id = `1:${event.id}:${npub}`
      if (this.active.has(id)) continue
      let record = posts.get(id)
      if (!record) {
        record = {
          id, source: "post", authorNpub: nip19.npubEncode(event.pubkey), authorPubkey: event.pubkey,
          targetNpub: npub, eventId: event.id, createdAt: event.created_at, expiresAt,
          content: "", summary: "", services: [], transports: [], tags: [],
        }
        posts.set(id, record)
      }
      record.services.push({name: protocol, protocol, port, path})
    }
    for (const [id, record] of posts) this.active.set(id, record)
    return posts.size > 0
  }

  private replace({id, createdAt, eventId}: Revision, record: AnnouncementRecord | null) {
    const current = this.active.get(id) ?? this.removed.get(id)
    if (current && !isRecordNewer({createdAt, eventId}, current)) return false

    if (record) {
      this.active.set(id, record)
      this.removed.delete(id)
    } else {
      this.active.delete(id)
      this.removed.set(id, {id, createdAt, eventId})
    }
    return true
  }

  expire(now = Date.now() / 1000) {
    for (const {id, createdAt, eventId, expiresAt, source} of this.active.values()) {
      if (expiresAt !== undefined && expiresAt <= now) {
        this.active.delete(id)
        if (source !== "post") this.removed.set(id, {id, createdAt, eventId})
      }
    }
  }

  nextExpiration() {
    let next = Infinity
    for (const record of this.active.values()) next = Math.min(next, record.expiresAt ?? Infinity)
    return next
  }
}
