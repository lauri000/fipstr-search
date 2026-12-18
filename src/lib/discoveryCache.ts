import type {Event} from "nostr-tools"

import {HOUR, type RelayCheck} from "./crawl"
import {db} from "./db"
import {Monitors} from "./monitors"
import {isRecordNewer} from "./normalize"
import {MAX_PUBLISHERS, type RelayList} from "./outboxes"

const CHECK = "check:"
const MONITORS = "monitor-reports"
const OUTBOXES = "outboxes"

// Relay evidence is optional. Its failure must never block the bootstrap feeds.
export async function loadDiscovery() {
  const [reports, lists, rows] = await Promise.all([
    db.meta.get(MONITORS), db.meta.get(OUTBOXES), db.meta.where("key").startsWith(CHECK).toArray(),
  ])
  const recent = rows.sort((a, b) => b.updatedAt - a.updatedAt)
  const keep = recent.filter((row, i) => i < 6500 && row.updatedAt > Date.now() - 7 * 24 * HOUR)
  if (keep.length < recent.length) await db.meta.bulkDelete(recent.slice(keep.length).map((row) => row.key))
  return {
    monitors: (reports?.value ?? []) as Event[],
    lists: (lists?.value ?? []) as RelayList[],
    checks: keep.map((row) => row.value as RelayCheck),
  }
}

export function saveChecks(checks: RelayCheck[]) {
  return db.meta.bulkPut(checks.map((check) => ({
    key: CHECK + check.url, updatedAt: check.checkedAt, value: check,
  })))
}

// A second tab can already have a newer restriction or a withdrawn relay list.
export function saveReports(reports: Event[]) {
  return db.transaction("rw", db.meta, async () => {
    const cached = await db.meta.get(MONITORS)
    const monitors = new Monitors(cached?.value as Event[] | undefined)
    let changed = false
    for (const event of reports) if (monitors.add(event)) changed = true
    if (!changed) return MONITORS
    return db.meta.put({key: MONITORS, updatedAt: Date.now(), value: monitors.snapshot()})
  })
}

export function saveOutboxes(lists: RelayList[]) {
  return db.transaction("rw", db.meta, async () => {
    const cached = await db.meta.get(OUTBOXES)
    const previous = (cached?.value ?? []) as RelayList[]
    const merged = new Map(previous.map((list) => [list.pubkey, list]))
    let changed = false
    for (const list of lists) {
      const current = merged.get(list.pubkey)
      if (current && !isRecordNewer(list, current)) continue
      // Only a new revision moves the publisher to the end of the cache.
      merged.delete(list.pubkey)
      merged.set(list.pubkey, list)
      changed = true
    }
    if (!changed) return OUTBOXES
    const value = [...merged.values()].slice(-MAX_PUBLISHERS)
    return db.meta.put({key: OUTBOXES, updatedAt: Date.now(), value})
  })
}
