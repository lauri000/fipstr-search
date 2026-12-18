import {
  getMonitorFrequency,
  getRelayDiscoveryAcceptedKinds,
  getRelayDiscoveryRequirements,
  getRelayDiscoverySupportedNIPs,
  getRelayDiscoveryTypes,
  getRelayDiscoveryURL,
  RELAY_DISCOVERY_KIND,
  RELAY_MONITOR_ANNOUNCEMENT_KIND,
} from "applesauce-common/helpers/relay-discovery"
import {getExpirationTimestamp} from "applesauce-core/helpers/expiration"
import {normalizeRelayUrl} from "applesauce-core/helpers/relays"
import type {Event, Filter} from "nostr-tools"

// https://github.com/hzrd149/applesauce/blob/040025bb/apps/examples/src/examples/relay/remote-monitor-liveness.tsx#L39-L43
export const MONITOR_RELAYS = ["wss://relay.nostr.watch/"]
export const MONITOR_KEYS = [
  "9ba046db56b8e6682c48af8d6425ffe80430a3cd0854d95381af27c5d27ca0f7",
  "9ba6484003e8e88600f97ebffd897b2fe82753082e8e0cd8ea19aac0ff2b712b",
]

const MAX_REPORTS = 2_000
const MAX_AGE = 24 * 3600
const CLOCK_SKEW = 60
const PRIVATE_SUFFIX = /(?:^|\.)(?:localhost|local|localdomain|localnet|internal|private|alt|intranet|corp|lan|home|arpa|invalid|test|example|onion|i2p|loki|fips)$/
const WILDCARD_DNS = [
  "nip.io", "sslip.io", "xip.io", "xip.name", "localtest.me", "lvh.me", "vcap.me", "localhost.direct",
  "local.gd", "traefik.me", "localho.st", "localtest.host", "localhost.run", "rbndr.us",
]

// Only for automatic requests. Browser JavaScript cannot inspect the final DNS answer.
export function isPublicHost(host: string) {
  if (!host || host.length > 253 || PRIVATE_SUFFIX.test(host)) return false
  if (WILDCARD_DNS.some((suffix) => host === suffix || host.endsWith("." + suffix))) return false
  // Requiring an alphabetic TLD excludes shorthand and alternate numeric IP formats.
  if (!/\.[a-z]{2,63}$/.test(host)) return false
  if (host.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return false
  return true
}

export function publicRelay(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length > 512 || /[\\?#\s\p{Cc}]/u.test(raw)) return
  const host = /^wss:\/\/([a-z0-9.-]+)(?::443)?(?:\/|$)/i.exec(raw)?.[1].toLowerCase()
  if (!host || !isPublicHost(host)) return
  try {
    return normalizeRelayUrl(raw)
  } catch {
    return
  }
}

// A monitor can keep the same announcement for months. Limit reports per
// publisher so a more active monitor cannot crowd out the other publisher.
export function monitorFilters(nowSecs: number): Filter[] {
  return [
    {kinds: [RELAY_MONITOR_ANNOUNCEMENT_KIND], authors: MONITOR_KEYS, limit: MONITOR_KEYS.length},
    ...MONITOR_KEYS.map((author) => ({
      kinds: [RELAY_DISCOVERY_KIND], authors: [author], since: nowSecs - MAX_AGE, limit: MAX_REPORTS,
    })),
  ]
}

type Report = {event: Event; blocked: boolean; readable: boolean; search: boolean}

// https://github.com/nostr-protocol/nips/blob/master/66.md
// A write restriction or a proof-of-work requirement alone does not restrict reads.
function inspect(event: Event): Report {
  let info: {limitation?: {auth_required?: unknown; payment_required?: unknown}; supported_nips?: unknown} | null
  try {
    info = JSON.parse(event.content || "{}")
  } catch {
    info = null
  }
  const limits = info?.limitation
  const kinds = getRelayDiscoveryAcceptedKinds(event)
  const allowList = kinds.some((kind) => !kind.startsWith("!"))
  const supports = (kind: string) => !kinds.includes("!" + kind) && (!allowList || kinds.includes(kind))
  const blocked = !info || typeof info !== "object" || Array.isArray(info) ||
    event.tags.some(([key, net]) => key === "n" && net !== "clearnet") ||
    getRelayDiscoveryTypes(event).some((type) => /^private/i.test(type)) ||
    getRelayDiscoveryRequirements(event).some((req) => /^(auth|payment|auth_required|payment_required)$/i.test(req)) ||
    Boolean(limits?.auth_required || limits?.payment_required) ||
    !["1", "37195", "30078"].some(supports)
  const read = event.tags.find(([key]) => key === "rtt-read")?.[1]
  const readable = !!read && /^\d+(\.\d+)?$/.test(read) && Number.isFinite(Number(read))
  const search = supports("1") && (getRelayDiscoverySupportedNIPs(event).includes("50") ||
    (Array.isArray(info?.supported_nips) && info.supported_nips.includes(50)))
  return {event, blocked, readable, search}
}

function newer(next: Event, previous?: Event) {
  return !previous || next.created_at > previous.created_at ||
    (next.created_at === previous.created_at && next.id < previous.id)
}

function fresh(event: Event, now: number, age: number) {
  return event.created_at <= now + CLOCK_SKEW && event.created_at + age > now &&
    (getExpirationTimestamp(event) ?? Infinity) > now
}

class Monitor {
  announcement?: Event
  reports = new Map<string, Report>()

  maxAge(now: number) {
    if (!this.announcement || !fresh(this.announcement, now, 90 * MAX_AGE)) return MAX_AGE
    const value = this.announcement.tags.find(([name]) => name === "frequency")?.[1]
    if (!value || !/^\d+$/.test(value)) return MAX_AGE
    const frequency = getMonitorFrequency(this.announcement)
    return frequency && frequency > 0 ? Math.min(MAX_AGE, frequency * 3) : MAX_AGE
  }
}

// The relay layer verifies signatures before ingestion. Keep expired winners
// until the history window closes, so a replay cannot revive an older report.
export class Monitors {
  private monitors = new Map(MONITOR_KEYS.map((key) => [key, new Monitor()]))

  constructor(cached: Event[] = []) {
    for (const event of cached.slice(0, (MAX_REPORTS + 1) * MONITOR_KEYS.length)) this.add(event)
  }

  add(event: Event) {
    const monitor = this.monitors.get(event.pubkey)
    const now = Math.floor(Date.now() / 1000)
    if (!monitor || !Number.isSafeInteger(event.created_at) || event.created_at > now + CLOCK_SKEW) return
    if (event.content.length > 8192 || event.tags.length > 128 || JSON.stringify(event).length > 12_288) return
    if (event.kind === RELAY_MONITOR_ANNOUNCEMENT_KIND) {
      if (!newer(event, monitor.announcement)) return
      monitor.announcement = event
      return true
    }
    if (event.kind !== RELAY_DISCOVERY_KIND || event.created_at + MAX_AGE <= now) return
    const url = publicRelay(getRelayDiscoveryURL(event) ?? "")
    if (!url || !newer(event, monitor.reports.get(url)?.event)) return
    if (!monitor.reports.has(url) && monitor.reports.size >= MAX_REPORTS) {
      // A full cache still accepts a new relay when an old observation is stale.
      for (const [other, report] of monitor.reports) {
        if (report.event.created_at + MAX_AGE <= now) monitor.reports.delete(other)
      }
      if (monitor.reports.size >= MAX_REPORTS) return
    }
    monitor.reports.set(url, inspect(event))
    return true
  }

  blocked(url: string, nowSecs: number) {
    for (const monitor of this.monitors.values()) {
      const report = monitor.reports.get(url)
      if (report?.blocked && fresh(report.event, nowSecs, monitor.maxAge(nowSecs))) return true
    }
    return false
  }

  candidate(url: string, now: number) {
    let candidate: {search: boolean} | undefined
    for (const monitor of this.monitors.values()) {
      const report = monitor.reports.get(url)
      if (!report || !fresh(report.event, now, monitor.maxAge(now))) continue
      if (report.blocked) return
      if (report.readable) candidate = {search: report.search || candidate?.search === true}
    }
    return candidate
  }

  candidates(nowSecs: number) {
    const candidates = new Map<string, {search: boolean}>()
    for (const monitor of this.monitors.values()) {
      for (const url of monitor.reports.keys()) {
        if (candidates.has(url)) continue
        const current = this.candidate(url, nowSecs)
        if (current) candidates.set(url, current)
      }
    }
    return candidates
  }

  snapshot() {
    const events: Event[] = []
    for (const monitor of this.monitors.values()) {
      if (monitor.announcement) events.push(monitor.announcement)
      for (const report of monitor.reports.values()) events.push(report.event)
    }
    return events
  }
}
