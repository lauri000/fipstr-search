import type {Event} from "nostr-tools"
import {beforeEach, expect, it} from "vitest"

import {clearDirectoryState} from "./db"
import {loadDiscovery, saveOutboxes, saveReports} from "./discoveryCache"
import {MONITOR_KEYS, Monitors} from "./monitors"
import {MAX_PUBLISHERS, type RelayList} from "./outboxes"

const now = Math.floor(Date.now() / 1000)
const relay = "wss://read.example.org/"

function list(n: number): RelayList {
  return {pubkey: n.toString(16).padStart(64, "0"), eventId: "b".repeat(64), createdAt: now, relays: [relay]}
}

beforeEach(clearDirectoryState)

it("keeps a restrictive monitor report when a stale tab saves its snapshot", async () => {
  const old: Event = {
    id: "b".repeat(64), kind: 30166, pubkey: MONITOR_KEYS[0], content: "", sig: "", created_at: now - 1,
    tags: [["d", relay], ["rtt-read", "1"]],
  }
  const restriction = {...old, id: "c".repeat(64), created_at: now, tags: [...old.tags, ["R", "auth"]]}
  const second = {...old, pubkey: MONITOR_KEYS[1], id: "d".repeat(64)}
  await saveReports([old])
  const stale = await loadDiscovery()
  await saveReports([restriction])
  await saveReports([...stale.monitors, second])
  const {monitors} = await loadDiscovery()
  expect(monitors).toEqual([restriction, second])
  expect(new Monitors(monitors).candidates(now).size).toBe(0)
})

it("merges concurrent publisher updates and retains the withdrawal with the lowest event ID", async () => {
  const original = list(1)
  const withdrawn = {...original, eventId: "a".repeat(64), relays: []}
  await Promise.all([saveOutboxes([original, list(2)]), saveOutboxes([withdrawn, list(3)])])
  await saveOutboxes([original])
  const {lists} = await loadDiscovery()
  expect(lists).toHaveLength(3)
  expect(lists).toEqual(expect.arrayContaining([withdrawn, list(2), list(3)]))
})

it("retains the most recently inserted or updated publisher lists", async () => {
  await saveOutboxes(Array.from({length: MAX_PUBLISHERS}, (_, i) => list(i)))
  const revised = {...list(0), createdAt: now + 1}
  await saveOutboxes([revised, list(1), list(MAX_PUBLISHERS)])
  const {lists} = await loadDiscovery()
  expect(lists).toHaveLength(MAX_PUBLISHERS)
  expect(lists.slice(-2)).toEqual([revised, list(MAX_PUBLISHERS)])
  expect(lists).not.toContainEqual(list(1))
})
