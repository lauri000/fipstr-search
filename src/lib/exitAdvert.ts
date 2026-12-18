import type {Event} from "nostr-tools"

// Public subset of DEFAULT_RELAYS and the v1 reader in
// https://github.com/fr34aky/fips-exit/blob/3a3033d5/payd/proto/src/lib.rs
export const EXIT_KIND = 30_078
export const EXIT_RELAYS = [
  "wss://nos.lol/",
  "wss://relay.snort.social/",
  "wss://relay.nostr.net/",
  "wss://nostr.bitcoiner.social/",
  "wss://relay.primal.net/",
]

export type ExitAdvert = {
  name: string
  about: string
  country?: string
  access: "open" | "allow-list" | "paid"
  uplinkMbit?: number
  upPermille?: number
  expiresAt: number
  priceMsatPerGb?: number
  packages: {id: string; bytes: number; sat: number; days: number}[]
}

// ISO 3166-1 assigned codes only. Even a well-formed "XX" fails the upstream reader.
const COUNTRIES = new Set([
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI",
  "BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN",
  "CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK",
  "FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM",
  "HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN",
  "KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK",
  "ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP",
  "NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW",
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF",
  "TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI",
  "VN VU WF WS YE YT ZA ZM ZW",
].join(" ").split(" "))

function tidy(text = "", limit: number) {
  // Match upstream's one-line text without stripping the joiners used in Persian and Indic scripts.
  const visible = text
    .replace(/\p{White_Space}/gu, " ")
    .replace(/[\p{Cc}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u115f\u1160\u2800\u3164\uffa0]/gu, "")
    .trim().replace(/ +/g, " ")
  return Array.from(visible).slice(0, limit).join("").trimEnd()
}

function integer(value: string | undefined, max: number, min = 1) {
  if (!value || !/^(?:0|[1-9]\d*)$/.test(value)) return undefined
  const n = Number(value)
  return n >= min && n <= max ? n : undefined
}

// Ignore unrelated application events and excessive clock skew before
// recording a replacement. An expired winner still supersedes older adverts.
export function isExitCandidate(event: Event, nowSecs: number) {
  return event.kind === EXIT_KIND && event.tags.find(([name]) => name === "d")?.[1] === "fips-exit" &&
    Number.isSafeInteger(event.created_at) && event.created_at >= 0 && event.created_at <= nowSecs + 600
}

// Called after the pool has verified the signature. Singleton tags use the first occurrence.
export function parseExitAdvert(event: Event, nowSecs: number): ExitAdvert | null {
  const tag = (name: string) => event.tags.find(([key]) => key === name)
  const value = (name: string) => tag(name)?.[1]

  if (!isExitCandidate(event, nowSecs) || value("v") !== "1") return null
  const access = value("access")
  if (access !== "open" && access !== "allow-list" && access !== "paid") return null

  const expiresAt = integer(value("expiration"), Math.max(nowSecs, event.created_at) + 31 * 86400)
  if (!expiresAt || expiresAt <= nowSecs) return null
  const country = tag("country")
  if (country && !COUNTRIES.has(country[1])) return null

  const advert: ExitAdvert = {
    name: tidy(value("name"), 40),
    about: tidy(value("about"), 200),
    country: country?.[1],
    access,
    uplinkMbit: integer(value("uplink"), 100_000),
    upPermille: integer(value("up"), 1000, 0),
    expiresAt,
    packages: [],
  }
  if (access !== "paid") return advert

  // Check all required paid terms, retaining only the advertised prices.
  const price = integer(value("price"), 1_000_000_000_000)
  const methods = tag("pay")?.slice(1) ?? []
  if (!price || !integer(value("port"), 65535) || methods.length > 8) return null
  if (!methods.some((method) => ["bolt11", "onchain", "cashu", "channel"].includes(method))) return null
  advert.priceMsatPerGb = price

  const mints = new Set<string>()
  for (const [key, id, size, cost, duration] of event.tags) {
    if (key === "mint") {
      if (!id || id.length > 256 || !/^https?:\/\/[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/.test(id)) return null
      if (mints.has(id) || mints.size >= 4) return null
      mints.add(id)
    } else if (key === "package") {
      if (!id || !/^[a-zA-Z0-9._-]{1,20}$/.test(id)) return null
      if (advert.packages.length >= 8 || advert.packages.some((pkg) => pkg.id === id)) return null
      const bytes = integer(size, 1_000_000_000_000_000)
      const sat = integer(cost, 100_000_000_000)
      const days = integer(duration, 3660)
      if (!bytes || !sat || !days) return null
      advert.packages.push({id, bytes, sat, days})
    }
  }
  return advert
}
