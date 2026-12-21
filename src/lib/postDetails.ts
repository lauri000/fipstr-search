import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import {getDisplayName, getProfileContent, getProfilePicture} from "applesauce-core/helpers/profile"
import type {Filter} from "nostr-tools/filter"
import {verifyEvent, type Event} from "nostr-tools/pure"
import {catchError, defer, EMPTY, from, mergeMap, Subscription, timer} from "rxjs"

import {withinEventLimits} from "./directoryRecords"
import {isRecordNewer} from "./normalize"
import type {RelayClient} from "./relayClient"
import type {AnnouncementRecord, PostDetails, PostSource} from "./types"

const BATCH_SIZE = 64
const RETRY_MS = 60_000
type Watch = {source: PostSource; listener: (details: PostDetails) => void; cachedOnly: boolean}
type Profile = {eventId: string; createdAt: number; expiresAt?: number; details: PostDetails}

function cache<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value!)
}

function usable(event: Event) {
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || !withinEventLimits(event)) return false
  // RelayClient verifies signatures. nostr-tools reuses that verification here.
  return (getExpirationTimestamp(event) ?? Infinity) > Date.now() / 1000 && verifyEvent(event)
}

function profileDetails(event: Event): PostDetails | undefined {
  try {
    const metadata = getProfileContent(event)
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return
    const name = getDisplayName(metadata)
    const picture = getProfilePicture(metadata)
    const details: PostDetails = {}
    if (name && name.length <= 100 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) details.name = name
    if (picture && picture.length <= 2048 && /^https:\/\//i.test(picture)) {
      const url = new URL(picture)
      if (!url.username && !url.password) details.picture = url.href
    }
    return details
  } catch {
    // Metadata is arbitrary JSON. Even a field used by a helper may have the wrong type.
    return undefined
  }
}

// Only source references enter the directory cache. The bounded text and
// profile caches live for one running directory and are shared across cards.
export class PostDetailsStore {
  private readonly sources = new Map<string, AnnouncementRecord>()
  private readonly notes = new Map<string, string>()
  private readonly profiles = new Map<string, Profile>()
  private readonly watches = new Set<Watch>()
  private readonly retryAt = new Map<string, number>()
  private connection?: {client: RelayClient; notes: string[]; profiles: string[]}
  private wakeup?: Subscription
  private batch?: Subscription

  register(record: AnnouncementRecord) {
    this.sources.set(record.eventId, record)
  }

  remove(id: string) {
    this.sources.delete(id)
    this.notes.delete(id)
    for (const watch of this.watches) {
      if (watch.source.eventId !== id) continue
      this.watches.delete(watch)
      watch.listener({})
    }
    if (!this.watches.size) this.cancel()
  }

  remember(event: Event) {
    const source = this.sources.get(event.id)
    if (!source || event.kind !== 1 || source.authorPubkey !== event.pubkey || source.createdAt !== event.created_at
      || this.notes.has(event.id) || !usable(event)) return
    cache(this.notes, event.id, event.content, 256)
    for (const watch of this.watches) if (watch.source.eventId === event.id) this.emit(watch)
  }

  private profile(event: Event) {
    if (!usable(event) || event.created_at > Date.now() / 1000 + 600) return
    const previous = this.profiles.get(event.pubkey)
    const revision = {createdAt: event.created_at, eventId: event.id}
    if (previous && !isRecordNewer(revision, previous)) return
    const details = profileDetails(event)
    if (!details) return
    cache(this.profiles, event.pubkey, {...revision, details, expiresAt: getExpirationTimestamp(event)}, 512)
    for (const watch of this.watches) if (watch.source.authorPubkey === event.pubkey) this.emit(watch)
  }

  private emit({source, listener}: Watch) {
    const profile = this.profiles.get(source.authorPubkey)
    const details = (profile?.expiresAt ?? Infinity) > Date.now() / 1000 ? profile?.details : undefined
    listener({content: this.notes.get(source.eventId), ...details})
  }

  watch(source: PostSource, listener: Watch["listener"], cachedOnly = false) {
    const record = this.sources.get(source.eventId)
    if (!record || record.authorPubkey !== source.authorPubkey || record.createdAt !== source.createdAt
      || (record.expiresAt ?? Infinity) <= Date.now() / 1000) return () => {}
    const watch = {source, listener, cachedOnly}
    this.watches.add(watch)
    this.emit(watch)
    if (!cachedOnly) this.schedule()
    return () => {
      this.watches.delete(watch)
      if (!this.watches.size) this.cancel()
    }
  }

  connect(client: RelayClient, notes: string[], profiles: string[]) {
    this.connection = {client, notes, profiles}
    this.schedule()
  }

  private cancel() {
    this.wakeup?.unsubscribe()
    this.batch?.unsubscribe()
    this.batch = undefined
  }

  disconnect() {
    this.cancel()
    this.connection = undefined
    this.retryAt.clear()
  }

  stop() {
    this.disconnect()
    this.watches.clear()
    this.notes.clear()
    this.profiles.clear()
  }

  private schedule(delay = 40) {
    if (!this.connection || this.batch || !this.watches.size) return
    this.wakeup?.unsubscribe()
    this.wakeup = timer(delay).subscribe(() => this.lookup())
  }

  private lookup() {
    if (!this.connection) return
    const {client, notes, profiles} = this.connection
    const ids = new Set<string>()
    const authors = new Set<string>()
    const now = Date.now()
    let next = Infinity
    const request = (keys: Set<string>, key: string) => {
      const retry = this.retryAt.get(key) ?? 0
      if (retry > now) next = Math.min(next, retry)
      else keys.add(key)
    }
    for (const watch of this.watches) {
      // Disclosing extra results can reuse text received through discovery, without starting a lookup.
      if (watch.cachedOnly) continue
      const {eventId, authorPubkey} = watch.source
      if (!this.notes.has(eventId)) request(ids, eventId)
      const profile = this.profiles.get(authorPubkey)
      if (profile?.expiresAt !== undefined) {
        if (profile.expiresAt * 1000 <= now) {
          this.profiles.delete(authorPubkey)
          for (const other of this.watches) if (other.source.authorPubkey === authorPubkey) this.emit(other)
        } else next = Math.min(next, profile.expiresAt * 1000)
      }
      if (!this.profiles.has(authorPubkey)) request(authors, authorPubkey)
      if (ids.size >= BATCH_SIZE || authors.size >= BATCH_SIZE) break
    }
    if (!ids.size && !authors.size) {
      if (Number.isFinite(next)) this.schedule(Math.min(next - now, 2_147_483_647))
      return
    }

    // One finite request per relay, including when a local override serves both kinds.
    const jobs = new Map<string, Filter[]>()
    const add = (relays: string[], filter: Filter) => {
      for (const url of relays) {
        if (client.backoff(url) <= 0) jobs.set(url, [...(jobs.get(url) ?? []), filter])
      }
    }
    if (ids.size) add(notes, {kinds: [1], ids: [...ids], limit: ids.size})
    if (authors.size) add(profiles, {kinds: [0], authors: [...authors], limit: authors.size})
    const batch = this.batch = new Subscription()
    batch.add(from(jobs).pipe(
      mergeMap(([url, filters]) => defer(() => client.read(url, filters, false)).pipe(catchError(() => EMPTY)), 2),
    ).subscribe({
      next: (event) => {
        if (event === "EOSE") return
        if (event.kind === 1 && ids.has(event.id)) this.remember(event)
        if (event.kind === 0 && authors.has(event.pubkey)) this.profile(event)
      },
      complete: () => {
        for (const key of [...ids, ...authors]) cache(this.retryAt, key, Date.now() + RETRY_MS, 2048)
        this.batch = undefined
        this.schedule()
      },
    }))
  }
}
