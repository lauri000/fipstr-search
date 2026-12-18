import {schnorr} from "@noble/curves/secp256k1.js"
import {nip19} from "nostr-tools"

type WebsiteUrl = {npub: string; protocol: string; port: string; path: string}

// Match whole tokens first so a valid-looking prefix cannot hide another host.
const CANDIDATE = /(?<![\w+./:@-])(?:https?|wss?):\/\/[^\s<>"`“”‘’]+/gi
const FIPS_URL = /^(https?|wss?):\/\/(npub1[a-z0-9]{58})\.fips\.?(?::(\d{1,5}))?([/?#].*)?$/i

function stripPunctuation(token: string) {
  // Keep balanced parentheses in paths, e.g. [guide](https://…/guide(v2)).
  const extra: Record<string, number> = {}
  for (const [open, close] of ["()", "[]", "{}"]) {
    extra[close] = token.split(close).length - token.split(open).length
  }

  let end = token.length
  while (end > 0) {
    const char = token[end - 1]
    if (extra[char] > 0) extra[char]--
    else if (!".,;!?…'".includes(char)) break
    end--
  }
  return token.slice(0, end)
}

function isFipsIdentity(npub: string) {
  try {
    const decoded = nip19.decode(npub)
    if (decoded.type !== "npub" || decoded.data.length !== 64 || nip19.npubEncode(decoded.data) !== npub) {
      return false
    }
    // Like FIPS's decode_npub, require a valid x-only secp256k1 public key.
    schnorr.utils.lift_x(BigInt(`0x${decoded.data}`))
    return true
  } catch {
    return false
  }
}

export function extractWebsiteUrls(content: string): WebsiteUrl[] {
  const urls: WebsiteUrl[] = []
  const identities = new Map<string, boolean>()
  for (const [token] of content.matchAll(CANDIDATE)) {
    if (/[\\\x00-\x1f\x7f]/.test(token)) continue
    const match = FIPS_URL.exec(stripPunctuation(token))
    if (!match) continue

    const [, scheme, label, port = "", resource = ""] = match
    if (port && (Number(port) === 0 || Number(port) > 65535)) continue
    const npub = label.toLowerCase()
    if (!identities.has(npub)) identities.set(npub, isFipsIdentity(npub))
    if (!identities.get(npub)) continue

    const path = resource.startsWith("/") ? resource : `/${resource}`
    urls.push({npub, protocol: scheme.toLowerCase(), port, path})
  }
  return urls
}
