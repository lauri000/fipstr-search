import type {ExitAdvert} from "./exitAdvert"

export const DISCOVERY_KIND = 37_195
export const OVERLAY_ID = "fips-overlay-v1"

export type ResultKind = "services" | "exits" | "nodes"
// One endpoint can have both an owner advert and mentions.
export type SearchFilter = ResultKind | "mentions"

export type DiscoveryService = {
  name: string
  description?: string
  protocol: string
  port: string
  path?: string
}

export type OverlayEndpoint = {
  transport: string
  addr: string
}

export type OverlayAdvertRecord = {
  protocol: string
  version: string
  endpoints: OverlayEndpoint[]
  signalRelays: string[]
  stunServers: string[]
  expiresAt?: number
}

export type PostDetails = {content?: string; name?: string; picture?: string}

export type PostSource = {
  eventId: string
  authorPubkey: string
  authorRank?: number
  createdAt: number
  owner: boolean
}

export type AnnouncementRecord = {
  id: string
  source: "owner" | "overlay" | "exit" | "post"
  authorPubkey: string
  authorNpub: string
  targetNpub: string
  eventId: string
  createdAt: number
  discriminator?: string
  alias?: string
  services: DiscoveryService[]
  expiresAt?: number
  exit?: ExitAdvert
  overlay?: OverlayAdvertRecord
}

type Evidence = {
  sourceCount: number
  lastSeenAt: number
}

// Only mixed endpoints need separate display and ordering data for Mentions.
type MentionFields = Evidence & {url?: string; services: string}

type ServiceEvidence = {
  ownerService?: DiscoveryService & {eventId: string; createdAt: number; expiresAt: number; signer: string}
}

export type DirectoryEntry = Evidence & ServiceEvidence & {
  id: string
  kind: ResultKind
  npub: string
  alias?: string
  summary: string
  services: DiscoveryService[]
  url?: string
  mention?: MentionFields
  postSources?: PostSource[]
  badges: string[]
  exit?: ExitAdvert
  overlay?: OverlayAdvertRecord
}

type ResultFields = ServiceEvidence & {
  id: string
  kind: ResultKind
  title: string
  alias: string
  summary: string
  services: string
  npub: string
  host: string
  url?: string
  exit?: ExitAdvert
  overlayEndpoints: string
  overlayRelays: string
  capabilities: string
  protocol: string
  postSources?: PostSource[]
  badges: string[]
}

export type SearchDocument = ResultFields & Evidence & {indexedUrl?: string; mention?: MentionFields}

export type DirectorySearchResult = ResultFields & {
  score?: number
}

export type TrustSnapshot = {
  enabled: boolean
  minimum: number
  state: "off" | "loading" | "ready" | "unavailable"
  source: "shared" | "personal"
  viewer?: string
  relay?: string
  ranked: number
  total: number
}

export type DirectorySnapshot = {
  trust?: TrustSnapshot
  status: string
  hydrated: boolean
  syncing: boolean
  relays: string[]
  error?: string
  revision?: number
  progress?: import("./discovery").Progress
  expanded?: boolean
  isolated?: boolean
}

export type Revision = Pick<AnnouncementRecord, "id" | "createdAt" | "eventId"> & {revalidate?: boolean}

export type SyncState = {
  removed?: Revision[]
  lastSyncAt?: number
}

export type MetaRecord = {
  key: string
  value: unknown
  updatedAt: number
}

export type DirectoryRuntime = {
  setTrust?: (enabled: boolean, viewer?: string, minimum?: number) => void
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DirectorySnapshot
  search: (query: string, filter?: SearchFilter) => DirectorySearchResult[]
  watchPost?: (source: PostSource, listener: (details: PostDetails) => void) => () => void
  watchCachedPost?: DirectoryRuntime["watchPost"]
  start: () => () => void
  updateRelays: (relays: string[], expanded?: boolean) => Promise<void>
}
