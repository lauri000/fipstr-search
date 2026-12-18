import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import {getOutboxes} from "applesauce-core/helpers/mailboxes"
import {createOutboxMap, selectOptimalRelays} from "applesauce-core/helpers/relay-selection"
import type {Event} from "nostr-tools"

import {publicRelay} from "./monitors"
import {isRecordNewer} from "./normalize"
import type {AnnouncementRecord} from "./types"

export const MAX_PUBLISHERS = 1024

// A post or a human announcement can name a different FIPS identity.
// Ask for the signer of the evidence. Never infer relays from the target.
export function publishers(records: Iterable<AnnouncementRecord>) {
  const keys = new Set<string>()
  for (const {authorPubkey} of records) {
    if (/^[0-9a-f]{64}$/.test(authorPubkey)) keys.add(authorPubkey)
  }
  return keys
}

export type RelayList = {
  pubkey: string
  eventId: string
  createdAt: number
  expiresAt?: number
  relays: string[]
}

export class Outboxes {
  readonly lists = new Map<string, RelayList>()

  constructor(cached: RelayList[] = []) {
    for (const list of cached.slice(0, MAX_PUBLISHERS)) this.lists.set(list.pubkey, list)
  }

  add(event: Event, now: number) {
    if (event.kind !== 10002 || event.created_at > now + 60 || !Number.isSafeInteger(event.created_at)) return
    const current = this.lists.get(event.pubkey)
    const revision = {createdAt: event.created_at, eventId: event.id}
    if (current && !isRecordNewer(revision, current)) return
    if (!current && this.lists.size >= MAX_PUBLISHERS) this.lists.delete(this.lists.keys().next().value!)
    // Keep an expired revision to suppress replay. Do not retain note content.
    const tags = event.tags.slice(0, 256).filter(([name, value]) => name === "r" && publicRelay(value))
    const relays = getOutboxes({...event, tags})
    const list = {
      pubkey: event.pubkey, ...revision, expiresAt: getExpirationTimestamp(event),
      relays: [...new Set(relays)].slice(0, 8),
    }
    this.lists.delete(event.pubkey)
    this.lists.set(event.pubkey, list)
    return list
  }

  routes(authors: Set<string>, now: number, exclude: (url: string) => boolean) {
    const users = []
    for (const [pubkey, list] of this.lists) {
      if (!authors.has(pubkey) || (list.expiresAt !== undefined && list.expiresAt <= now)) continue
      const relays = list.relays.map(publicRelay).filter((url): url is string => !!url && !exclude(url))
      if (relays.length) users.push({pubkey, relays})
    }
    const selected = selectOptimalRelays(users, {maxRelaysPerUser: 2, maxConnections: 2 * users.length})
    const routes = new Map<string, string[]>()
    for (const [url, group] of Object.entries(createOutboxMap(selected))) {
      routes.set(url, group.map(({pubkey}) => pubkey).sort())
    }
    return routes
  }
}
