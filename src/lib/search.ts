import MiniSearch, {type Options, type SearchResult} from "minisearch"

import type {DirectoryEntry, SearchDocument, SearchFilter} from "./types"
import {toSearchDocument} from "./normalize"

export const SEARCH_OPTIONS = {
  fields: ["title", "alias", "summary", "services", "indexedUrl", "npub", "overlayEndpoints", "overlayRelays", "capabilities", "protocol"],
  storeFields: [
    "kind",
    "sourceCount",
    "lastSeenAt",
    "title",
    "alias",
    "summary",
    "services",
    "npub",
    "host",
    "url",
    "exit",
    "overlayEndpoints",
    "overlayRelays",
    "capabilities",
    "protocol",
    "ownerService",
    "mention",
    "postSources",
    "badges",
  ],
  searchOptions: {
    boost: {
      title: 4,
      alias: 4,
      services: 3,
      npub: 2,
      overlayEndpoints: 2,
      capabilities: 2,
      overlayRelays: 1,
      protocol: 1,
    },
    prefix: true,
  },
} satisfies Options<SearchDocument>

type StoredSearchResult = SearchDocument & Pick<SearchResult, "score" | "match">

export function buildSearchIndex(entries: Iterable<DirectoryEntry> = []) {
  const index = new MiniSearch<SearchDocument>(SEARCH_OPTIONS)
  for (const entry of entries) index.add(toSearchDocument(entry))
  return index
}

function compareBrowse(a: StoredSearchResult, b: StoredSearchResult) {
  // Put usable services and exits together before node records. Recency breaks
  // ties between entries with the same number of independent signing keys.
  return Number(a.kind === "nodes") - Number(b.kind === "nodes")
    || b.sourceCount - a.sourceCount
    || b.lastSeenAt - a.lastSeenAt
    || a.title.localeCompare(b.title, "en")
    || a.id.localeCompare(b.id, "en")
}

const directFields = new Set(["title", "alias", "protocol", "overlayEndpoints", "capabilities"])

function matchPriority(result: StoredSearchResult, query: string) {
  if (
    result.title.toLowerCase() === query || result.npub === query
    || result.host === query || result.url?.toLowerCase() === query
  ) return 2

  // A common transport like UDP can score lower than a rare mention in a URL path.
  const fields = result.match[query]
  return Array.isArray(fields) && fields.some((field) => directFields.has(field)) ? 1 : 0
}

export function searchDirectory(index: MiniSearch<SearchDocument>, query: string, filter?: SearchFilter) {
  const trimmed = query.trim()
  const mentions = filter === "mentions"
  const results = index.search(trimmed || MiniSearch.wildcard, {
    // Search addresses and post provenance without matching an advert's name or description.
    fields: mentions ? ["indexedUrl", "npub", "protocol", "capabilities"] : undefined,
    filter: mentions
      ? result => result.kind === "services" && !!result.postSources?.length
      : filter ? result => result.kind === filter : undefined,
    prefix: trimmed.length >= 2,
    fuzzy: trimmed.length > 3 ? 0.2 : false,
  }) as unknown as StoredSearchResult[]

  // MiniSearch returns fresh result objects. Apply post evidence before ordering,
  // site grouping and author ranking, leaving the merged listing intact for All.
  if (mentions) {
    for (const result of results) {
      if (!result.ownerService) continue
      const title = `${result.protocol.toUpperCase()} service`
      Object.assign(result, result.mention, {title, alias: title, summary: "", ownerService: undefined})
    }
  }

  if (!trimmed) return results.sort(compareBrowse)

  const normalized = trimmed.toLowerCase()
  return results.sort((a, b) =>
    matchPriority(b, normalized) - matchPriority(a, normalized)
    || b.score - a.score
    || compareBrowse(a, b),
  )
}
