import type {Filter} from "nostr-tools"

import {SERVICE_ID} from "./serviceAdvert"
import {DISCOVERY_KIND, OVERLAY_ID} from "./types"
import {EXIT_KIND} from "./exitAdvert"

export const CONCURRENCY = 6
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE

export type Candidate = {search: boolean; authors?: string[]}
export type RelayCheck = {
  url: string
  checkedAt: number
  responded: boolean
  failures: number
  added: number
  totalAdded: number
  since?: number
  fullAt?: number
  route?: "outbox" | "monitor" | "bootstrap" | "search"
}

export function listingFilters(since?: number, authors?: string[], initialServices = false): Filter[] {
  const common = {...(since ? {since} : {}), ...(authors ? {authors} : {})}
  return [
    {kinds: [DISCOVERY_KIND], "#d": [OVERLAY_ID], limit: 500, ...common},
    {kinds: [DISCOVERY_KIND], "#d": [SERVICE_ID], limit: 250, ...(initialServices && !authors ? {} : common)},
    {kinds: [EXIT_KIND], "#d": ["fips-exit"], limit: 250, ...common},
    {kinds: [1], "#t": ["fips"], limit: 500, ...common},
  ]
}

export function searchFilter(since?: number): Filter {
  return {kinds: [1], search: ".fips", limit: 500, ...(since ? {since} : {})}
}

// Milliseconds for scheduling. Nostr timestamps and cursors use seconds.
export function dueAt(check: RelayCheck) {
  const delay = check.failures ? Math.min(6 * HOUR, MINUTE * 2 ** Math.min(9, check.failures - 1))
    : check.totalAdded ? 15 * MINUTE : 2 * HOUR
  return check.checkedAt + delay
}

export function nextVisits(
  candidates: Map<string, Candidate>, history: Map<string, RelayCheck>, busy: Set<string>,
  now: number, slots: number, backoff: (url: string) => number, freshFirst = true,
) {
  const fresh: string[] = []
  const due: string[] = []
  for (const url of candidates.keys()) {
    if (busy.has(url)) continue
    const check = history.get(url)
    if (check && dueAt(check) > now) continue
    if (backoff(url) > 0) continue
    if (check) due.push(url)
    else fresh.push(url)
  }

  // Reserve capacity for both new arrivals and overdue checks.
  due.sort((a, b) => dueAt(history.get(a)!) - dueAt(history.get(b)!))
  const urls: string[] = []
  let i = 0, j = 0
  while (urls.length < slots && (i < fresh.length || j < due.length)) {
    if (j === due.length || (i < fresh.length && (urls.length % 2 === 0) === freshFirst)) urls.push(fresh[i++])
    else urls.push(due[j++])
  }
  return urls
}

export function checkResult(url: string, previous: RelayCheck | undefined, started: number, responded: boolean,
  added: number, route: RelayCheck["route"], full: boolean): RelayCheck {
  return {
    url, checkedAt: started, responded, added, route,
    failures: responded ? 0 : (previous?.failures ?? 0) + 1,
    totalAdded: (previous?.totalAdded ?? 0) + added,
    // Use request start and a two-minute overlap to allow for clock differences.
    since: responded ? Math.floor(started / 1000) - 120 : previous?.since,
    fullAt: responded && full ? started : previous?.fullAt,
  }
}
