import type {groupSiteResults} from "../OriginalPost"

type Results = ReturnType<typeof groupSiteResults>
type Row = Results[number]

function belowMinimum(row: Row, minimum: number) {
  if ("kind" in row && (row.kind !== "services" || row.ownerService)) return false
  const posts = "sources" in row ? row.sources.values() : row.postSources ?? []
  let hasPost = false
  for (const {owner, authorRank: rank} of posts) {
    if (owner || rank === undefined || !Number.isInteger(rank) || rank < 0 || rank >= minimum) return false
    hasPost = true
  }
  return hasPost
}

// URL normalizes default ports and the root slash for HTTP(S) and WS(S).
function normalizedUrl(text: string) {
  if (!/^(?:ws|http)s?:\/\//i.test(text)) return
  try {
    const url = new URL(text.toLowerCase())
    if (url.pathname !== "/" && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1)
    return url
  } catch {
    return
  }
}

function exactMatch(query: string) {
  const text = query.trim().toLowerCase()
  const name = text.replace(/\/$/, "")
  const requested = normalizedUrl(text)
  return (row: Row) => {
    if (!name) return false
    if ("kind" in row && (name === row.npub || name === row.host)) return true
    const urls = "urls" in row ? row.urls : row.url ? [row.url] : []
    return urls.some(raw => {
      const url = normalizedUrl(raw)
      return url && (url.href === requested?.href || name === url.host || name === url.hostname
        || name === url.hostname.replace(/\.fips$/, ""))
    })
  }
}

// Partition whole cards in the incoming search order. A single unscored source
// keeps its entire site visible, even if it mentions only a secondary URL.
export function partitionTrustResults(results: Results, query: string, minimum: number) {
  const visible: Results = []
  const more: Results = []
  const exact = exactMatch(query)
  for (const row of results) {
    if (belowMinimum(row, minimum) && !exact(row)) more.push(row)
    else visible.push(row)
  }
  return {visible, more}
}
