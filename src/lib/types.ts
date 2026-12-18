import type {Event} from "nostr-tools"
import type {ExitAdvert} from "./exitAdvert"

export const DISCOVERY_KIND = 37_195

export type ResultKind = "services" | "exits" | "nodes"

export type DirectoryRecordSource = "announcement" | "overlay" | "exit"

export type DiscoveryTransport = {
  protocol: string
  addr: string
  port: string
}

export type DiscoveryService = {
  name: string
  protocol?: string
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
  createdAt: number
  owner: boolean
}

export type AnnouncementRecord = {
  id: string
  source: DirectoryRecordSource | "post"
  authorPubkey: string
  authorNpub: string
  targetNpub: string
  eventId: string
  createdAt: number
  discriminator?: string
  alias?: string
  content: string
  summary: string
  transports: DiscoveryTransport[]
  services: DiscoveryService[]
  tags: string[][]
  expiresAt?: number
  exit?: ExitAdvert
  overlay?: OverlayAdvertRecord
}

type Evidence = {
  sourceCount: number
  lastSeenAt: number
}

export type DirectoryEntry = Evidence & {
  id: string
  kind: ResultKind
  npub: string
  alias?: string
  summary: string
  transports: DiscoveryTransport[]
  services: DiscoveryService[]
  tags: string[][]
  content: string
  url?: string
  announcementCount: number
  announcerPubkeys: string[]
  canonicalAnnouncementId: string
  canonicalEventId: string
  canonicalAuthorPubkey: string
  hasAnnouncement: boolean
  hasOverlayAdvert: boolean
  canReannounce: boolean
  postSources?: PostSource[]
  announcementServices?: string
  badges: string[]
  exit?: ExitAdvert
  overlay?: OverlayAdvertRecord
}

type ResultFields = {
  id: string
  kind: ResultKind
  title: string
  alias: string
  summary: string
  services: string
  transports: string
  npub: string
  host: string
  url?: string
  announcementCount: number
  exit?: ExitAdvert
  overlayEndpoints: string
  overlayRelays: string
  capabilities: string
  protocol: string
  canReannounce: boolean
  postSources?: PostSource[]
  announcementServices?: string
  badges: string[]
}

export type SearchDocument = ResultFields & Evidence

export type DirectorySearchResult = ResultFields & {
  score?: number
  announcedByViewer: boolean
}

export type DirectorySnapshot = {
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

export type Revision = Pick<AnnouncementRecord, "id" | "createdAt" | "eventId">

export type SyncState = {
  removed?: Revision[]
  lastSyncAt?: number
}

export type MetaRecord = {
  key: string
  value: unknown
  updatedAt: number
}

export type UnsignedDiscoveryEvent = Pick<Event, "kind" | "created_at" | "tags" | "content">

export type PublishSigner = {
  method: "nip07"
  pubkey: string
  npub: string
  signEvent: (event: UnsignedDiscoveryEvent) => Promise<Event>
}

export type AuthSnapshot = {
  status: "anonymous" | "authenticating" | "authenticated"
  extensionAvailable: boolean
  error?: string
  pubkey?: string
  npub?: string
  method?: PublishSigner["method"]
}

export type DirectoryRuntime = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => DirectorySnapshot
  search: (query: string, viewerPubkey?: string, kinds?: readonly ResultKind[]) => DirectorySearchResult[]
  watchPost?: (source: PostSource, listener: (details: PostDetails) => void) => () => void
  start: () => () => void
  reannounce: (resultId: string, signer: PublishSigner) => Promise<void>
  updateRelays: (relays: string[], expanded?: boolean) => Promise<void>
}

export type AuthRuntime = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => AuthSnapshot
  connectWithExtension: () => Promise<void>
  getSigner: () => PublishSigner | null
  logout: () => void
}
