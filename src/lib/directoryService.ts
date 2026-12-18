import {SimplePool, matchFilter, verifyEvent, type Event, type Filter} from "nostr-tools"

import {loadDirectoryState, saveDirectoryState, saveRelaySettings} from "./db"
import {DEFAULT_RELAYS} from "./defaultRelays"
import {EXIT_KIND, EXIT_RELAYS} from "./exitAdvert"
import {DirectoryRecords} from "./directoryRecords"
import {buildDirectoryNodes, buildDirectoryServices} from "./normalize"
import {buildSearchIndex, searchDirectory} from "./search"
import {
  DISCOVERY_KIND,
  type DirectoryEntry,
  type DirectoryRuntime,
  type DirectorySearchResult,
  type DirectorySnapshot,
  type PublishSigner,
  type ResultKind,
  type SyncState,
} from "./types"

const SYNC_MAX_WAIT_MS = 4_500
const PERSIST_DEBOUNCE_MS = 150

type SubCloser = {
  close: (reason?: string) => void
}

type RelayPool = Pick<SimplePool, "destroy" | "publish" | "querySync" | "subscribe">

type DiscoveryFeed = {label: string; relays: string[]; filter: Filter; queryOnly?: boolean}

const SEARCH_RELAYS = ["wss://search.nos.today/", "wss://relay.ditto.pub/"]

function discoveryFeeds(relays: string[]): DiscoveryFeed[] {
  return [
    {
      label: "fips-post-search",
      relays: import.meta.env.VITE_USE_LOCAL_RELAY || import.meta.env.VITE_USE_TEST_RELAY ? relays : SEARCH_RELAYS,
      filter: {kinds: [1], search: ".fips", limit: 500},
      queryOnly: true,
    },
    {label: "fips-posts", relays, filter: {kinds: [1], "#t": ["fips"], limit: 500}},
    {label: "fips-discovery", relays, filter: {kinds: [DISCOVERY_KIND]}},
    {
      label: "fips-exit",
      relays: import.meta.env.VITE_USE_LOCAL_RELAY || import.meta.env.VITE_USE_TEST_RELAY ? relays : EXIT_RELAYS,
      filter: {kinds: [EXIT_KIND], "#d": ["fips-exit"]},
    },
  ]
}

function normalizeRelays(relays: string[]) {
  return Array.from(
    new Set(
      relays
        .map((relay) => relay.trim())
        .filter(Boolean),
    ),
  )
}

function formatNodeCount(count: number) {
  return `${count} node${count === 1 ? "" : "s"}`
}

function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return "Unknown relay error"
}

function cloneTags(tags: string[][]) {
  return tags.map((tag) => [...tag])
}

function createPool() {
  return new SimplePool({
    enablePing: true,
    enableReconnect: true,
  })
}

export class DirectoryService implements DirectoryRuntime {
  private relays: string[]
  private readonly pool: RelayPool
  private readonly listeners = new Set<() => void>()

  private records = new DirectoryRecords()
  private nodes = new Map<string, DirectoryEntry>()
  private services = new Map<string, DirectoryEntry>()
  private index = buildSearchIndex([])

  private subscriptions: SubCloser[] = []
  private generation = 0
  private expiryTimer?: ReturnType<typeof setTimeout>
  private persistTimer?: ReturnType<typeof setTimeout>
  private pendingLastSyncAt?: number
  private started = false

  private state: DirectorySnapshot

  constructor(relays = DEFAULT_RELAYS, pool: RelayPool = createPool()) {
    this.relays = normalizeRelays(relays)
    this.pool = pool

    this.state = {
      status: "Loading cached directory...",
      hydrated: false,
      syncing: true,
      nodesCount: 0,
      relayCount: this.relays.length,
      relays: [...this.relays],
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = () => this.state

  search = (query: string, viewerPubkey?: string, kinds?: readonly ResultKind[]): DirectorySearchResult[] => {
    return searchDirectory(this.index, query, kinds).map(({sourceCount, lastSeenAt, ...result}) => {
      const entries = result.kind === "nodes" ? this.nodes : this.services
      return {
        ...result,
        announcedByViewer: viewerPubkey ? entries.get(result.id)?.announcerPubkeys.includes(viewerPubkey) ?? false : false,
      }
    })
  }

  start = () => {
    if (this.started) {
      return this.stop
    }

    this.started = true
    void this.bootstrap(++this.generation)

    return this.stop
  }

  reannounce = async (resultId: string, signer: PublishSigner) => {
    const node = this.services.get(resultId) ?? this.nodes.get(resultId)

    if (!node) {
      throw new Error("This node is not currently available for re-announcement.")
    }

    if (!node.canReannounce) {
      throw new Error("Only human directory entries can be re-announced.")
    }

    const signedEvent = await signer.signEvent({
      kind: DISCOVERY_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: cloneTags(node.tags),
      content: node.content,
    })

    if (signedEvent.kind !== DISCOVERY_KIND) {
      throw new Error("Signer returned the wrong event kind.")
    }

    if (!verifyEvent(signedEvent)) {
      throw new Error("Signer returned an invalid event signature.")
    }

    if (signedEvent.pubkey !== signer.pubkey) {
      throw new Error("Signer returned a mismatched public key.")
    }

    const publishResults = await Promise.allSettled(this.pool.publish(this.relays, signedEvent, {maxWait: SYNC_MAX_WAIT_MS}))
    const successCount = publishResults.filter((result) => result.status === "fulfilled").length

    if (successCount === 0) {
      const firstFailure = publishResults.find((result) => result.status === "rejected")
      throw new Error(firstFailure?.status === "rejected" ? errorMessage(firstFailure.reason) : "Failed to publish announcement.")
    }

    this.handleIncomingEvent(signedEvent)
  }

  updateRelays = async (relays: string[]) => {
    const normalized = normalizeRelays(relays)

    if (normalized.length === 0) {
      throw new Error("Add at least one relay URL.")
    }

    const unchanged =
      normalized.length === this.relays.length &&
      normalized.every((relay, index) => relay === this.relays[index])

    await saveRelaySettings(normalized)

    if (unchanged) {
      return
    }

    this.relays = normalized
    this.setState({
      relayCount: this.relays.length,
      relays: [...this.relays],
    })

    if (!this.started) {
      return
    }

    await this.refreshRelaySubscriptions()
  }

  private stop = () => {
    if (!this.started) {
      return
    }

    this.started = false
    this.generation++
    clearTimeout(this.expiryTimer)
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
      void this.persistCurrentState(this.pendingLastSyncAt ?? Date.now())
    }
    this.closeSubscriptions()
    this.pool.destroy()
  }

  private emit() {
    for (const listener of this.listeners) {
      listener()
    }
  }

  private setState(patch: Partial<DirectorySnapshot>) {
    this.state = {...this.state, ...patch}
    this.emit()
  }

  private getLiveStatusMessage() {
    let exits = 0
    for (const entry of this.services.values()) if (entry.kind === "exits") exits++
    const count = this.services.size - exits
    return `Watching ${this.relays.length} relays · ${count} service${count === 1 ? "" : "s"} · ${exits} exit${exits === 1 ? "" : "s"} · ${formatNodeCount(this.nodes.size)}`
  }

  private async bootstrap(generation: number) {
    const {announcements, syncState, relays} = await loadDirectoryState()
    if (generation !== this.generation) return

    if (relays?.length) this.relays = normalizeRelays(relays)
    this.records = new DirectoryRecords(announcements, syncState?.removed)
    this.rebuildNodesAndIndex()
    if (this.records.active.size < announcements.length) this.schedulePersist(syncState?.lastSyncAt ?? Date.now())

    this.setState({
      hydrated: true,
      syncing: true,
      nodesCount: this.nodes.size,
      relayCount: this.relays.length,
      relays: [...this.relays],
      lastSyncAt: syncState?.lastSyncAt,
      error: undefined,
      status:
        this.nodes.size > 0 ? `Loaded ${formatNodeCount(this.nodes.size)} from cache` : "No cached node announcements yet",
    })
    await this.refreshRelaySubscriptions()
  }

  private closeSubscriptions() {
    for (const subscription of this.subscriptions) subscription.close("directory refresh")
    this.subscriptions = []
  }

  private async refreshRelaySubscriptions() {
    const generation = ++this.generation
    this.closeSubscriptions()
    this.setState({syncing: true, error: undefined, status: "Syncing discovery announcements..."})

    const feeds = discoveryFeeds(this.relays)
    const batches = await Promise.allSettled(feeds.map(({relays, filter}) =>
      this.pool.querySync(relays, filter, {maxWait: SYNC_MAX_WAIT_MS}),
    ))
    if (generation !== this.generation) return

    // A partial or empty relay response should not erase the local cache.
    const errors: string[] = []
    batches.forEach((batch, index) => {
      if (batch.status === "rejected") {
        errors.push(errorMessage(batch.reason))
        return
      }
      const {relays, filter, label} = feeds[index]
      for (const event of batch.value) {
        if (matchFilter(filter, event)) this.ingest(event)
      }
      if (feeds[index].queryOnly) return
      this.subscriptions.push(this.pool.subscribe(relays, filter, {
        label,
        onevent: (event) => {
          if (generation === this.generation && matchFilter(filter, event)) this.handleIncomingEvent(event)
        },
      }))
    })

    const offline = errors.length === feeds.length
    if (!offline) this.refreshResults()
    this.setState({
      syncing: false,
      error: [...new Set(errors)].join(" · ") || undefined,
      status: offline ? "Relay sync failed. Showing the cached directory." : this.getLiveStatusMessage(),
    })
  }

  private ingest(event: Event) {
    if (!verifyEvent(event)) return false
    return event.kind === 1 ? this.records.addPost(event) : this.records.apply(event)
  }

  private handleIncomingEvent(event: Event) {
    if (!this.started || !this.ingest(event)) return
    this.refreshResults()
  }

  private refreshResults() {
    this.rebuildNodesAndIndex()
    const lastSyncAt = Date.now()
    this.schedulePersist(lastSyncAt)
    this.setState({nodesCount: this.nodes.size, lastSyncAt, status: this.getLiveStatusMessage()})
  }

  private rebuildNodesAndIndex() {
    this.records.expire()
    this.nodes = buildDirectoryNodes(this.records.active.values())
    this.services = buildDirectoryServices(this.records.active.values())
    // A single corpus keeps MiniSearch's relevance scores comparable across kinds.
    this.index = buildSearchIndex([...this.services.values(), ...this.nodes.values()])

    clearTimeout(this.expiryTimer)
    const next = this.records.nextExpiration()
    if (Number.isFinite(next)) {
      // Browser timers wrap past 2^31-1 ms. Wake and re-check long lifetimes.
      this.expiryTimer = setTimeout(() => this.refreshResults(), Math.min(next * 1000 - Date.now(), 2_147_483_647))
    }
  }

  private schedulePersist(lastSyncAt: number) {
    this.pendingLastSyncAt = lastSyncAt

    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
    }

    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      const persistedAt = this.pendingLastSyncAt ?? Date.now()
      this.pendingLastSyncAt = undefined
      void this.persistCurrentState(persistedAt)
    }, PERSIST_DEBOUNCE_MS)
  }

  private async persistCurrentState(lastSyncAt: number) {
    const syncState: SyncState = {
      lastSyncAt,
      removed: [...this.records.removed.values()],
    }

    await saveDirectoryState(
      Array.from(this.records.active.values()),
      syncState,
    )
  }
}

export const directoryService = new DirectoryService()
