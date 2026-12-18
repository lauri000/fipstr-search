import MiniSearch, {type Options, type SearchResult} from "minisearch"

import type {DirectoryEntry, ResultKind, SearchDocument} from "./types"
import {toSearchDocument} from "./normalize"

export const SEARCH_OPTIONS = {
  fields: ["title", "alias", "summary", "services", "url", "transports", "npub", "overlayEndpoints", "overlayRelays", "capabilities", "protocol"],
  storeFields: [
    "kind",
    "sourceCount",
    "lastSeenAt",
    "title",
    "alias",
    "summary",
    "services",
    "transports",
    "npub",
    "host",
    "url",
    "announcementCount",
    "exit",
    "overlayEndpoints",
    "overlayRelays",
    "capabilities",
    "protocol",
    "canReannounce",
    "announcementServices",
    "postSources",
    "badges",
  ],
  searchOptions: {
    boost: {
      title: 4,
      alias: 4,
      services: 3,
      npub: 2,
      transports: 2,
      overlayEndpoints: 2,
      capabilities: 2,
      overlayRelays: 1,
      protocol: 1,
    },
    prefix: true,
  },
} satisfies Options<SearchDocument>

type StoredSearchResult = SearchDocument & Pick<SearchResult, "score" | "match">

export function createSearchIndex(documents: SearchDocument[] = []) {
  const index = new MiniSearch<SearchDocument>(SEARCH_OPTIONS)

  if (documents.length > 0) {
    index.addAll(documents)
  }

  return index
}

export function buildSearchIndex(entries: Iterable<DirectoryEntry>) {
  return createSearchIndex(Array.from(entries, toSearchDocument))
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

const directFields = new Set(["title", "alias", "protocol", "transports", "overlayEndpoints", "capabilities"])

function matchPriority(result: StoredSearchResult, query: string) {
  if (
    result.title.toLowerCase() === query || result.npub === query
    || result.host === query || result.url?.toLowerCase() === query
  ) return 2

  // A common transport like UDP can score lower than a rare mention in a URL path.
  const fields = result.match[query]
  return Array.isArray(fields) && fields.some((field) => directFields.has(field)) ? 1 : 0
}

export function searchDirectory(index: MiniSearch<SearchDocument>, query: string, kinds: readonly ResultKind[] = []) {
  const trimmed = query.trim()
  const results = index.search(trimmed || MiniSearch.wildcard, {
    filter: kinds.length ? (result) => kinds.includes(result.kind) : undefined,
    prefix: trimmed.length >= 2,
    fuzzy: trimmed.length > 3 ? 0.2 : false,
  }) as unknown as StoredSearchResult[]

  if (!trimmed) return results.sort(compareBrowse)

  const normalized = trimmed.toLowerCase()
  return results.sort((a, b) =>
    matchPriority(b, normalized) - matchPriority(a, normalized)
    || b.score - a.score
    || compareBrowse(a, b),
  )
}
