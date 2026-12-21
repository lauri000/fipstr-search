import type {Filter} from "nostr-tools"
import {catchError, defer, EMPTY, finalize, from, mergeMap, retry, Subscription, tap, timeout, timer} from "rxjs"

import {checkResult, CONCURRENCY, HOUR, listingFilters, MINUTE, nextVisits, searchFilter,
  type Candidate, type RelayCheck} from "./crawl"
import type {DirectoryIndex} from "./directoryIndex"
import {loadDiscovery, saveChecks, saveOutboxes, saveReports} from "./discoveryCache"
import {EXIT_RELAYS} from "./exitAdvert"
import {monitorFilters, MONITOR_RELAYS, Monitors} from "./monitors"
import {Outboxes, publishers, type RelayList} from "./outboxes"
import type {RelayClient} from "./relayClient"

const FIPS_RELAYS = ["wss://relay.damus.io/", "wss://nos.lol/", "wss://offchain.pub/"]
export const SEARCH_RELAYS = ["wss://search.nos.today/", "wss://relay.ditto.pub/"]
export const LOOKUP_RELAYS = FIPS_RELAYS.slice(0, 2)
const seconds = () => Math.floor(Date.now() / 1000)

export type Settings = {relays: string[]; expanded: boolean; isolated: boolean}
export type Progress = {
  candidates: number
  checked: number
  responsive: number
  active: number
  live: number
}

type Job = {url: string; filters: Filter[][]; source: "monitor-list" | "lookup" | "search"}

// One instance owns one settings lifetime. The client owns the sockets.
export class Discovery {
  private readonly lifetime = new Subscription()
  private readonly bootstrap = new Map<string, "pending" | "online" | "offline">()
  private readonly busy = new Set<string>()
  private readonly useful = new Map<string, Subscription>()
  private readonly jobs: Job[] = []
  private readonly nextLookup = new Map<string, number>()
  private readonly dirty = new Set<string>()
  private freshFirst = true
  private monitors = new Monitors()
  private outboxes = new Outboxes()
  private candidates = new Map<string, Candidate>()
  readonly history = new Map<string, RelayCheck>()

  constructor(
    private readonly client: RelayClient,
    private readonly index: DirectoryIndex,
    private readonly settings: Settings,
    private readonly changed: () => void,
    private readonly cacheError: () => void,
  ) {}

  get syncing() {
    return [...this.bootstrap.values()].includes("pending")
  }

  get progress(): Progress {
    const checked = [...this.candidates.keys()].filter((url) => this.history.has(url))
    return {
      candidates: this.candidates.size,
      checked: checked.length,
      responsive: checked.filter((url) => this.history.get(url)?.responded).length,
      active: this.busy.size,
      live: [...this.bootstrap.values()].filter((state) => state === "online").length + this.useful.size,
    }
  }

  start() {
    const {relays, expanded, isolated} = this.settings
    const base = isolated ? relays : [...relays, ...FIPS_RELAYS, ...EXIT_RELAYS]
    for (const url of base) this.bootstrap.set(url, "pending")
    for (const url of this.bootstrap.keys()) this.watch(url)
    const search = isolated ? relays : SEARCH_RELAYS
    this.lifetime.add(timer(0, 30 * MINUTE).subscribe(() => {
      for (const url of search) this.enqueue({source: "search", url, filters: [[searchFilter()]]})
    }))
    if (expanded && !isolated) {
      this.lifetime.add(from(loadDiscovery().catch(() => { this.cacheError(); return undefined })).subscribe((cached) => {
        if (cached) {
          this.monitors = new Monitors(cached.monitors)
          this.outboxes = new Outboxes(cached.lists)
          for (const check of cached.checks) if (!this.history.has(check.url)) this.history.set(check.url, check)
        }
        this.replan()
        this.lifetime.add(timer(0, 30 * MINUTE).subscribe(() => {
          for (const url of MONITOR_RELAYS) {
            this.enqueue({source: "monitor-list", url, filters: monitorFilters(seconds()).map((filter) => [filter])})
          }
        }))
        this.lifetime.add(timer(0, 10_000).subscribe(() => this.lookup()))
        this.lifetime.add(timer(MINUTE, MINUTE).subscribe(() => this.replan()))
      }))
    }
    this.lifetime.add(timer(0, 1000).subscribe(() => this.pump()))
    this.lifetime.add(timer(5000, 5000).subscribe(() => this.persist()))
  }

  stop() {
    this.lifetime.unsubscribe()
    this.client.close()
    this.persist()
  }

  private watch(url: string) {
    // One REQ spans history and live updates. EOSE never starts a second history query.
    this.lifetime.add(defer(() => {
      const started = Date.now()
      const previous = this.history.get(url)
      const since = previous?.route === "bootstrap" && previous.fullAt && started - previous.fullAt < 24 * HOUR
        ? previous.since : undefined
      let added = 0
      const record = (ok: boolean) => {
        this.history.set(url, checkResult(url, previous, started, ok, added, "bootstrap", !since))
        this.bootstrap.set(url, ok ? "online" : "offline")
        this.changed()
      }
      return this.client.read(url, listingFilters(since), true).pipe(timeout(15 * MINUTE), tap({
        next: (event) => {
          if (event === "EOSE") return record(true)
          const revision = this.index.revision
          added += this.index.ingest(event)
          if (this.index.revision === revision) return
          if (this.bootstrap.get(url) === "online") record(true)
          else this.changed()
        },
        error: () => {
          if (this.bootstrap.get(url) !== "online") return record(false)
          // A disconnect after EOSE cannot undo the last complete history.
          this.bootstrap.set(url, "offline")
          this.changed()
        },
      }))
    }).pipe(
      retry({delay: () => timer(Math.max(this.client.backoff(url), 5000))}),
    ).subscribe())
  }

  private enqueue(job: Job) {
    if (!this.jobs.some((item) => item.source === job.source && item.url === job.url)) this.jobs.push(job)
  }

  private lookup() {
    if (this.jobs.some((job) => job.source === "lookup")) return
    const known = publishers(this.index.records.active.values())
    for (const key of this.nextLookup.keys()) if (!known.has(key)) this.nextLookup.delete(key)
    const now = Date.now()
    const due = (key: string) => this.nextLookup.get(key) ?? 0
    const authors = [...known].filter((key) => due(key) <= now).sort((a, b) => due(a) - due(b)).slice(0, 64)
    if (!authors.length) return
    for (const key of authors) this.nextLookup.set(key, now + MINUTE)
    for (const url of LOOKUP_RELAYS) {
      if (this.client.backoff(url) > 0) continue
      this.enqueue({url, filters: [[{kinds: [10002], authors, limit: authors.length}]], source: "lookup"})
    }
  }

  private replan() {
    const now = seconds()
    const candidates: Map<string, Candidate> = this.monitors.candidates(now)
    for (const url of this.bootstrap.keys()) candidates.delete(url)
    const routes = this.outboxes.routes(publishers(this.index.records.active.values()), now,
      (url) => candidates.has(url) || this.bootstrap.has(url) || this.monitors.blocked(url, now))
    const next = new Map<string, Candidate>()
    // A publisher hint is more specific than an untested general relay.
    for (const [url, authors] of routes) next.set(url, {authors, search: false})
    for (const [url, candidate] of candidates) next.set(url, candidate)
    this.candidates = next
    for (const [url, sub] of this.useful) if (!candidates.has(url)) sub.unsubscribe()
    for (const url of this.history.keys()) {
      if (!next.has(url) && !this.bootstrap.has(url) && !SEARCH_RELAYS.includes(url)) this.history.delete(url)
    }
    this.changed()
  }

  private pump() {
    for (const [url, sub] of this.useful) {
      if (!this.monitors.candidate(url, seconds())) sub.unsubscribe()
    }
    // Bound the attempt rate as well as concurrency, even on immediate errors.
    let slots = CONCURRENCY - this.busy.size
    for (const job of [...this.jobs]) {
      if (slots === 0) break
      if (this.busy.has(job.url)) continue
      this.jobs.splice(this.jobs.indexOf(job), 1)
      this.visit(job.url, job)
      slots--
    }
    if (!slots || !this.candidates.size) return
    const visits = nextVisits(this.candidates, this.history, this.busy, Date.now(), slots,
      (url) => this.client.backoff(url), this.freshFirst)
    if (visits.length % 2) this.freshFirst = !this.freshFirst
    for (const url of visits) {
      const current = this.candidates.get(url)
      if (current?.authors || this.monitors.candidate(url, seconds())) this.visit(url)
      else this.candidates.delete(url)
    }
  }

  // An expanded relay may have a cached cursor from an older reader.
  private readonly serviceHistory = new Set<string>()

  private visit(url: string, job?: Job) {
    const started = Date.now()
    const previous = this.history.get(url)
    const candidate = job ? undefined : this.candidates.get(url)
    const authors = candidate?.authors
    const route = authors ? "outbox" : "monitor"
    // A changed author set must never inherit an unrelated time cursor.
    const since = !authors && previous?.route === route && previous.fullAt && started - previous.fullAt < 24 * HOUR
      ? previous.since : undefined
    const filters: Filter[][] = job?.filters ?? []
    if (authors) {
      for (let i = 0; i < authors.length; i += 64) filters.push(listingFilters(undefined, authors.slice(i, i + 64)))
    } else if (!job) {
      filters.push(listingFilters(since, undefined, !this.serviceHistory.has(url)))
      if (this.monitors.candidate(url, seconds())?.search && !SEARCH_RELAYS.includes(url)) {
        filters.push([searchFilter(since)])
      }
    }
    let reportsChanged = false
    const lists: RelayList[] = []
    let replies = 0
    let added = 0
    this.busy.add(url)
    this.lifetime.add(from(filters).pipe(
      // Only two publisher batches can use a socket at once. Check expiring
      // evidence again when a batch leaves the queue.
      mergeMap((batch) => defer(() => {
        if (authors) {
          const now = seconds()
          if (this.monitors.blocked(url, now)) return EMPTY
          const known = publishers(this.index.records.active.values())
          const current = batch[0].authors!.filter((key) => {
            const list = this.outboxes.lists.get(key)
            return known.has(key) && list?.relays.includes(url) && (list.expiresAt ?? Infinity) > now
          })
          if (!current.length) return EMPTY
          batch = listingFilters(undefined, current)
        }
        return this.client.read(url, batch, false)
      }).pipe(catchError(() => EMPTY)), job ? filters.length : 2),
      finalize(() => this.busy.delete(url)),
    ).subscribe({
      next: (event) => {
        if (event === "EOSE") replies++
        else if (job?.source === "monitor-list") {
          if (this.monitors.add(event)) reportsChanged = true
        } else if (job?.source === "lookup") {
          const list = this.outboxes.add(event, seconds())
          if (list) lists.push(list)
        } else {
          added += this.index.ingest(event)
          this.changed()
        }
      },
      complete: () => {
        if (job?.source === "monitor-list" || job?.source === "lookup") {
          if (job.source === "lookup" && replies) {
            for (const key of filters[0][0].authors!) this.nextLookup.set(key, started + 6 * HOUR)
          }
          if (reportsChanged || lists.length) this.replan()
          if (reportsChanged) void saveReports(this.monitors.snapshot()).catch(this.cacheError)
          if (lists.length) void saveOutboxes(lists).catch(this.cacheError)
        } else if (job?.source === "search") {
          if (!this.bootstrap.has(url) && !this.candidates.has(url)) {
            this.history.set(url, checkResult(url, previous, started, replies > 0, added, "search", true))
          }
        } else if (this.candidates.has(url)) {
          if (!authors && replies === filters.length) this.serviceHistory.add(url)
          const success = replies > 0
          const check = checkResult(url, previous, started, success, added, route, !since)
          // A partial response proves liveness but must not advance a missed feed.
          if (replies < filters.length) {
            check.since = previous?.since
            check.fullAt = previous?.fullAt
          }
          this.history.set(url, check)
          this.dirty.add(url)
          if (success && added && !authors && this.useful.size < 2) this.promote(url, check)
        }
        this.changed()
      },
    }))
  }

  private promote(url: string, check: RelayCheck) {
    if (!this.monitors.candidate(url, seconds()) || this.useful.has(url)) return
    const lease = new Subscription(() => {
      this.useful.delete(url)
      if (!this.lifetime.closed) this.changed()
    })
    this.useful.set(url, lease)
    this.lifetime.add(lease)
    lease.add(timer(15 * MINUTE).subscribe(() => lease.unsubscribe()))
    lease.add(this.client.read(url, listingFilters(check.since), true).subscribe({
      next: (event) => {
        if (event === "EOSE") return
        const added = this.index.ingest(event)
        check.totalAdded += added
        this.dirty.add(url)
        this.changed()
      },
      error: () => lease.unsubscribe(),
    }))
  }

  private persist() {
    if (!this.dirty.size) return
    const checks = [...this.dirty].flatMap((url) => this.history.get(url) ?? [])
    this.dirty.clear()
    void saveChecks(checks).catch(() => {
      for (const check of checks) this.dirty.add(check.url)
      this.cacheError()
    })
  }
}
