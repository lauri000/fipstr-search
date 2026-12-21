import {describe, expect, it} from "vitest"

import {checkResult, dueAt, HOUR, listingFilters, MINUTE, nextVisits, searchFilter} from "./crawl"

const now = 1_800_000_000_000
const fresh = (url: string, added = 0) => checkResult(url, undefined, now, true, added, "monitor", true)

describe("background visits", () => {
  it("reserves capacity for new and overdue checks and skips busy and backed-off URLs", () => {
    const candidates = new Map(["a", "b", "c", "d", "e", "f", "g"].map((url) => [url, {search: false}]))
    const history = new Map([["a", fresh("a")], ["b", fresh("b", 1)]])
    const args = [candidates, history, new Set(["c"]), now + 2 * HOUR, 4, (url: string) => url === "d" ? 1 : 0] as const
    expect(nextVisits(...args)).toEqual(["e", "b", "f", "a"])
    expect(nextVisits(...args, false)).toEqual(["b", "e", "a", "f"])
    expect(nextVisits(candidates, history, new Set(), now, 1, () => 0)).toEqual(["c"])
  })

  it("backs off repeated failures and advances the cursor only after success", () => {
    const first = fresh("a", 3)
    expect(dueAt(first)).toBe(now + 15 * MINUTE)
    expect(first.since).toBe(now / 1000 - 120)
    expect(dueAt(fresh("b"))).toBe(now + 2 * HOUR)
    let check = checkResult("a", first, now + HOUR, false, 0, "monitor", false)
    expect(check.since).toBe(first.since)
    expect(dueAt(check) - check.checkedAt).toBe(MINUTE)
    for (let i = 0; i < 20; i++) check = checkResult("a", check, dueAt(check), false, 0, "monitor", false)
    expect(dueAt(check) - check.checkedAt).toBe(6 * HOUR)
    const recovered = checkResult("a", check, dueAt(check), true, 1, "monitor", false)
    expect(recovered).toMatchObject({failures: 0, totalAdded: 4, fullAt: now})
  })

  it("uses bounded filters with the fixed search literal and a separate publisher scope", () => {
    const authors = ["a".repeat(64)]
    expect(listingFilters(42, authors)).toEqual([
      {kinds: [37195], "#d": ["fips-overlay-v1"], limit: 500, since: 42, authors},
      {kinds: [37195], "#d": ["fips-services-v1"], limit: 250, since: 42, authors},
      {kinds: [30078], "#d": ["fips-exit"], limit: 250, since: 42, authors},
      {kinds: [1], "#t": ["fips"], limit: 500, since: 42, authors},
    ])
    const first = listingFilters(42, undefined, true)
    expect(first[0].since).toBe(42)
    expect(first[1]).toEqual({kinds: [37195], "#d": ["fips-services-v1"], limit: 250})
    expect(searchFilter(42)).toEqual({kinds: [1], search: ".fips", limit: 500, since: 42})
  })
})
