import type {Event} from "nostr-tools"
import {describe, expect, it} from "vitest"

import {EXIT_KIND, parseExitAdvert} from "./exitAdvert"

const now = 1_800_000_000
const paid = [["access", "paid"], ["price", "2000000"], ["pay", "future", "cashu"], ["port", "5170"]]

function advert(tags: string[][] = [], created_at = now): Event {
  return {
    id: "1".repeat(64), pubkey: "a".repeat(64), sig: "0".repeat(128), kind: EXIT_KIND,
    created_at, content: "",
    tags: [...tags, ["d", "fips-exit"], ["v", "1"], ["access", "allow-list"], ["expiration", String(now + 10800)]],
  }
}

describe("fips-exit v1 advertisements", () => {
  it("reads prices in msat per decimal GB and package prices in sat", () => {
    const event = advert([
      ...paid, ["name", "Nordic\n\u202eExit"], ["about", "A test exit"], ["country", "FI"],
      ["uplink", "100"], ["up", "995"], ["mint", "https://mint.example"],
      ["package", "1gb", "1000000000", "1500", "30"],
    ])
    expect(parseExitAdvert(event, now)).toEqual({
      name: "Nordic Exit", about: "A test exit", access: "paid", country: "FI",
      uplinkMbit: 100, upPermille: 995, expiresAt: now + 10800, priceMsatPerGb: 2000000,
      packages: [{id: "1gb", bytes: 1000000000, sat: 1500, days: 30}],
    })
  })

  it("omits out-of-bounds figures, truncates by code point and ignores terms on unpaid exits", () => {
    const event = advert([["access", "open"], ["uplink", "010"], ["up", "0"], ["name", "🌍".repeat(41)], ...paid])
    expect(parseExitAdvert(event, now)).toEqual({
      name: "🌍".repeat(40), about: "", access: "open", upPermille: 0, expiresAt: now + 10800, packages: [],
    })
    expect(parseExitAdvert(advert(), now)?.access).toBe("allow-list")
  })

  it("enforces the clock skew, maximum lifetime and expiry boundaries", () => {
    const limit = now + 600 + 31 * 86400
    expect(parseExitAdvert(advert([["expiration", String(limit)]], now + 600), now)?.expiresAt).toBe(limit)
    expect(parseExitAdvert(advert([["expiration", String(limit + 1)]], now + 600), now)).toBeNull()
    expect(parseExitAdvert(advert([], now + 601), now)).toBeNull()
    expect(parseExitAdvert(advert(), now + 10800)).toBeNull()
    expect(parseExitAdvert({...advert(), tags: advert().tags.slice(0, -1)}, now)).toBeNull()
    expect(parseExitAdvert({...advert(), kind: 1}, now)).toBeNull()
  })

  it.each([
    ["d", "other"], ["v", "2"], ["access", "unknown"], ["country", "XX"], ["country", "fi"],
    ["expiration", "+1800010800"], ["expiration", "01800010800"],
  ])("rejects an invalid first %s tag (%s)", (key, value) => {
    expect(parseExitAdvert(advert([[key, value]]), now)).toBeNull()
  })

  it.each([
    ["price", "1e3"], ["price", "0"], ["port", "65536"], ["pay", "unknown"],
    ["package", "bad", "1000", "0", "10"], ["mint", "file:///untrusted"],
  ])("rejects malformed paid terms (%s)", (...badTag) => {
    expect(parseExitAdvert(advert([badTag, ...paid]), now)).toBeNull()
  })
})
