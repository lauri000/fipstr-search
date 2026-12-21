import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import type {Event, Filter} from "nostr-tools"
import {catchError, concat, concatMap, EMPTY, exhaustMap, forkJoin, from, map, of, switchMap, timer, toArray} from "rxjs"

import {HOUR, MINUTE} from "./crawl"
import {db} from "./db"
import type {DirectoryIndex} from "./directoryIndex"
import {LOOKUP_RELAYS} from "./discovery"
import {publicRelay} from "./monitors"
import type {RelayClient} from "./relayClient"
import type {TrustSnapshot} from "./types"

// Pin the public observer (_@brainstorm.world), not its replaceable NIP-85 signing key.
const HOUSE = "be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a"
const SCORES = "wss://scores.brainstorm.world/"
const KEY = /^[0-9a-f]{64}$/
const BATCH = 64
const MAX_AUTHORS = 1024
const SETTINGS = "fipstr-wot-v1"

type Provider = {key: string; relay: string; source: TrustSnapshot["source"]; until: number}
type Score = {rank?: number; until: number}
type Cache = {key: string; relay: string; scores: Map<string, Score>}

export function trustStatus(enabled: boolean, viewer?: string, minimum = 10): TrustSnapshot {
  return {enabled, viewer, minimum, state: enabled ? "loading" : "off", source: "shared", ranked: 0, total: 0}
}

export function initialTrust() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS) ?? "null")
    if (typeof saved?.enabled === "boolean" && Number.isInteger(saved.minimum) &&
      saved.minimum >= 0 && saved.minimum <= 100) return trustStatus(saved.enabled, undefined, saved.minimum)
  } catch {
    // The browser may disallow storage. Preferences remain usable for the current page.
  }
  return trustStatus(true)
}

export function saveTrust(enabled: boolean, minimum: number) {
  try {
    localStorage.setItem(SETTINGS, JSON.stringify({enabled, minimum}))
  } catch {
    // Do not block switching off network requests if storage is unavailable.
  }
}

// RelayClient verifies signatures and filters. Never treat a partial history as a negative lookup.
function history(client: RelayClient, relay: string, filter: Filter) {
  return client.read(relay, [filter], false).pipe(toArray(), map((items) => {
    if (items.pop() !== "EOSE") throw new Error("Incomplete trust history")
    return items as Event[]
  }))
}

function newest(events: Event[]) {
  return events.filter((event) => Number.isSafeInteger(event.created_at) && event.created_at <= Date.now() / 1000 + 60)
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
}

function expiry(event: Event) {
  return (getExpirationTimestamp(event) ?? Infinity) * 1000
}

function providerRow(events: Event[], observer: string, source: Provider["source"]): Provider | undefined {
  const list = newest(events.filter((e) => e.kind === 10040 && e.pubkey === observer))[0]
  if (!list || expiry(list) <= Date.now()) return
  for (const [name, key, hint] of list.tags) {
    if (name !== "30382:rank" || !KEY.test(key)) continue
    const relay = publicRelay(hint)
    if (relay && (source === "personal" || relay === SCORES)) {
      return {key, relay, source, until: Math.min(Date.now() + HOUR, expiry(list))}
    }
  }
}

function resolveProvider(client: RelayClient, viewer?: string) {
  const lists = (relay: string, observer: string) =>
    history(client, relay, {kinds: [10040], authors: [observer], limit: 1})
  const shared = () => lists(SCORES, HOUSE).pipe(map((events) => {
    const provider = providerRow(events, HOUSE, "shared")
    if (!provider) throw new Error("No public rank provider")
    return provider
  }))
  if (!viewer || !KEY.test(viewer)) return shared()
  return forkJoin([...LOOKUP_RELAYS, SCORES].map((url) =>
    lists(url, viewer).pipe(catchError(() => of(undefined))),
  )).pipe(switchMap((responses) => {
    const complete = responses.filter((response) => response !== undefined)
    if (!complete.length) throw new Error("Cannot check personal provider")
    const personal = providerRow(complete.flat(), viewer, "personal")
    const result = personal ? of(personal) : shared()
    if (complete.length === responses.length) return result
    // Retry an incomplete provider lookup sooner than a confirmed selection.
    return result.pipe(map((p) => ({...p, until: Math.min(p.until, Date.now() + 5 * MINUTE)})))
  }))
}

function contributors(index: DirectoryIndex) {
  const keys = new Set<string>()
  for (const {source, authorPubkey} of index.records.active.values()) {
    if (source === "post" && KEY.test(authorPubkey)) keys.add(authorPubkey)
  }
  return [...keys]
}

function parseBatch(events: Event[], signer: string, keys: string[]) {
  const now = Date.now()
  const scores = new Map<string, Score>()
  // A malformed or expired replacement must not expose an older score.
  for (const event of newest(events)) {
    if (event.kind !== 30382 || event.pubkey !== signer) continue
    const ds = event.tags.filter(([tag]) => tag === "d")
    const key = ds[0]?.[1]
    if (!keys.includes(key) || scores.has(key)) continue
    const ranks = event.tags.filter(([tag]) => tag === "rank")
    const raw = ranks[0]?.[1]
    if (ds.length === 1 && ranks.length === 1 && /^(100|[1-9]?[0-9])$/.test(raw) && expiry(event) > now) {
      scores.set(key, {rank: Number(raw), until: Math.min(now + 6 * HOUR, expiry(event))})
    } else scores.set(key, {until: now + 15 * MINUTE})
  }
  for (const key of keys) if (!scores.has(key)) scores.set(key, {until: now + 15 * MINUTE})
  return scores
}

// One bounded cache per perspective. A different signer or relay invalidates all entries.
function fetchScores(client: RelayClient, provider: Provider, keys: string[]) {
  const {key, relay, source} = provider
  const slot = "wot-v1:" + source
  return from(db.meta.get(slot).catch(() => undefined)).pipe(switchMap((row) => {
    const cached = row?.value as Cache | undefined
    const scores = new Map<string, Score>()
    const missing: string[] = []
    for (const author of keys.slice(0, MAX_AUTHORS)) {
      const hit = cached?.key === key && cached.relay === relay && cached.scores instanceof Map
        ? cached.scores.get(author) : undefined
      if (hit && hit.until > Date.now() && (hit.rank === undefined ||
        (Number.isInteger(hit.rank) && hit.rank >= 0 && hit.rank <= 100))) scores.set(author, hit)
      else missing.push(author)
    }
    const batches = []
    for (let i = 0; i < missing.length; i += BATCH) batches.push(missing.slice(i, i + BATCH))
    return from(batches).pipe(
      concatMap((batch) => history(client, relay, {
        kinds: [30382], authors: [key], "#d": batch, limit: batch.length,
      }).pipe(map((events) => parseBatch(events, key, batch)))),
      toArray(),
      map((groups) => {
        for (const group of groups) for (const [author, score] of group) scores.set(author, score)
        if (groups.length) {
          const value: Cache = {key, relay, scores}
          void db.meta.put({key: slot, value, updatedAt: Date.now()}).catch(() => undefined)
        }
        return scores
      }),
    )
  }))
}

// A subscription belongs to a single relay session and account. Only changes to the
// directory or the refresh deadline cause reads. Search terms never reach this path.
export function trustUpdates(client: RelayClient, index: DirectoryIndex, viewer?: string) {
  let provider: Provider | undefined
  let revision = -1
  let next = 0
  let retry = 0
  const base = trustStatus(true, viewer)
  return timer(500, 5000).pipe(exhaustMap(() => {
    const now = Date.now()
    if (now < retry || (revision === index.revision && now < next)) return EMPTY
    revision = index.revision
    const keys = contributors(index)
    const total = keys.length
    const empty = {ranks: new Map<string, number>()}
    if (!total) {
      next = Infinity
      return of({...empty, trust: {...base, state: "ready" as const}})
    }
    const selected = provider && provider.until > now ? of(provider) : resolveProvider(client, viewer)
    return selected.pipe(
      switchMap((selected) => {
        provider = selected
        return fetchScores(client, selected, keys).pipe(map((scores) => {
          next = selected.until
          const ranks = new Map<string, number>()
          for (const [key, {rank, until}] of scores) {
            next = Math.min(next, until)
            if (rank !== undefined && until > Date.now() && selected.until > Date.now()) ranks.set(key, rank)
          }
          const trust: TrustSnapshot = {...base, total, state: "ready", source: selected.source,
            relay: selected.relay, ranked: ranks.size}
          return {ranks, trust}
        }))
      }),
      catchError(() => {
        retry = next = Date.now() + MINUTE
        const trust: TrustSnapshot = {...base, total, state: "unavailable",
          source: provider?.source ?? "shared", relay: provider?.relay}
        provider = undefined
        return of({...empty, trust})
      }),
    )
  }), switchMap((result) => {
    if (!result.ranks.size) return of(result)
    // A slow or stalled refresh must not extend the lifetime of a previous score.
    return concat(of(result), timer(Math.max(0, next - Date.now())).pipe(
      map(() => ({trust: {...base, total: result.trust.total}, ranks: new Map<string, number>()})),
    ))
  }))
}
