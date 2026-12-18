import {verifyEvent} from "nostr-tools/pure"
import {auditTime, from, Subject, Subscription} from "rxjs"

import {loadDirectoryState, saveRelaySettings} from "./db"
import {DEFAULT_RELAYS, getDefaultRelays} from "./defaultRelays"
import {DirectoryIndex} from "./directoryIndex"
import {Discovery, LOOKUP_RELAYS, SEARCH_RELAYS} from "./discovery"
import {ApplesauceClient, type RelayClient} from "./relayClient"
import {DISCOVERY_KIND, type DirectoryRuntime, type DirectorySnapshot, type PostDetails, type PostSource, type PublishSigner, type ResultKind} from "./types"

function configured(relays: string[]) {
  const urls = new Set<string>()
  for (const raw of relays) {
    if (!raw.trim()) continue
    const url = new URL(raw.trim())
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error("Use a ws or wss relay URL without credentials or a fragment.")
    }
    urls.add(url.href)
  }
  if (!urls.size) throw new Error("Add at least one relay URL.")
  return [...urls]
}

export class DirectoryService implements DirectoryRuntime {
  private readonly listeners = new Set<() => void>()
  private readonly changes = new Subject<void>()
  private index = new DirectoryIndex()
  private run?: Subscription
  private client?: RelayClient
  private session?: Discovery
  private expiry?: ReturnType<typeof setTimeout>
  private state: DirectorySnapshot

  constructor(relays = DEFAULT_RELAYS, private readonly createClient: () => RelayClient = () => new ApplesauceClient()) {
    const isolated = Boolean(import.meta.env.VITE_USE_LOCAL_RELAY || import.meta.env.VITE_USE_TEST_RELAY)
    const initial = isolated ? getDefaultRelays() : configured(relays)
    this.state = {
      status: "Loading cached directory...", hydrated: false, syncing: true,
      relays: initial, expanded: false, isolated,
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = () => this.state

  search = (query: string, viewerPubkey?: string, kinds?: readonly ResultKind[]) =>
    this.index.search(query, viewerPubkey, kinds)

  watchPost = (source: PostSource, listener: (details: PostDetails) => void) =>
    this.index.posts.watch(source, listener)

  start = () => {
    if (this.run) return this.stop
    const run = this.run = new Subscription()
    this.setState({hydrated: false, syncing: true, revision: undefined, error: undefined})
    // A continuous stream must not postpone a render or a disk write indefinitely.
    run.add(this.changes.pipe(auditTime(75)).subscribe(() => this.refresh()))
    run.add(this.changes.pipe(auditTime(250)).subscribe(() => this.flush()))
    run.add(from(loadDirectoryState()).subscribe({
      next: ({announcements, syncState, relays, expanded}) => {
        this.index = new DirectoryIndex(announcements, syncState?.removed)
        if (!this.state.isolated && relays?.length) {
          try {
            this.state = {...this.state, relays: configured(relays), expanded: expanded === true}
          } catch {
            // Do not silently substitute other publishing destinations.
            this.setState({relays: [], expanded: false, error: "Check the saved relay URLs in Settings."})
          }
        }
        this.connect()
        if (this.index.revision) this.changes.next()
      },
      error: () => {
        if (!this.state.isolated) this.state = {...this.state, relays: [], expanded: false}
        this.cacheError()
        this.connect()
      },
    }))
    return this.stop
  }

  private stop = () => {
    if (!this.run) return
    this.run.unsubscribe()
    this.run = undefined
    this.index.posts.stop()
    this.session?.stop()
    this.session = undefined
    this.client = undefined
    clearTimeout(this.expiry)
    this.flush()
  }

  private connect() {
    this.index.posts.disconnect()
    this.session?.stop()
    this.client = this.createClient()
    const {relays, expanded, isolated} = this.state
    this.index.posts.connect(this.client, isolated ? relays : SEARCH_RELAYS, isolated ? relays : LOOKUP_RELAYS)
    this.session = new Discovery(this.client, this.index, {relays, expanded: !!expanded, isolated: !!isolated},
      () => this.changes.next(), this.cacheError)
    this.session.start()
    this.refresh()
  }

  updateRelays = async (input: string[], expanded = !!this.state.expanded) => {
    if (this.state.isolated) throw new Error("A relay override is active.")
    if (this.run && !this.state.hydrated) throw new Error("Wait for the directory to load.")
    const relays = configured(input)
    await saveRelaySettings(relays, expanded)
    if (expanded === this.state.expanded && relays.join("\n") === this.state.relays.join("\n")) return
    this.setState({relays, expanded, error: undefined})
    if (this.run) this.connect()
  }

  reannounce = async (resultId: string, signer: PublishSigner) => {
    const entry = this.index.entries.get(resultId)
    const client = this.client
    if (!entry || !client) throw new Error("This node is not currently available for re-announcement.")
    if (!entry.canReannounce) throw new Error("Only human directory entries can be re-announced.")

    if (!this.state.relays.length) throw new Error("Save your relay settings before publishing.")
    const created_at = Math.floor(Date.now() / 1000)
    const signed = await signer.signEvent({
      kind: DISCOVERY_KIND, created_at,
      tags: entry.tags.map((tag) => [...tag]), content: entry.content,
    })
    if (signed.created_at !== created_at || signed.kind !== DISCOVERY_KIND || signed.pubkey !== signer.pubkey || !verifyEvent(signed)
      || signed.content !== entry.content || JSON.stringify(signed.tags) !== JSON.stringify(entry.tags)) {
      throw new Error("The signer returned an invalid announcement.")
    }
    if (client !== this.client || this.index.entries.get(resultId)?.canonicalEventId !== entry.canonicalEventId) {
      throw new Error("The relay settings or announcement changed. Try again.")
    }
    await client.publish(this.state.relays, signed)
    if (client !== this.client) return
    this.index.ingest(signed)
    this.changes.next()
  }

  private refresh() {
    if (!this.session) return
    const {syncing, progress} = this.session
    const offline = !syncing && !progress.live
    const disconnected = "No live relay responded. Retrying."
    if (this.index.revision !== this.state.revision) this.scheduleExpiry()
    this.setState({
      hydrated: true, revision: this.index.revision, progress, syncing,
      status: syncing ? "Syncing discovery announcements..." : `Watching ${progress.live} live relays`,
      error: this.state.error && this.state.error !== disconnected ? this.state.error : offline ? disconnected : undefined,
    })
  }

  private scheduleExpiry() {
    clearTimeout(this.expiry)
    const next = this.index.nextExpiration()
    if (!Number.isFinite(next)) return
    this.expiry = setTimeout(() => {
      this.index.expire()
      if (this.state.revision === this.index.revision) this.scheduleExpiry()
      else {
        this.refresh()
        this.changes.next()
      }
    }, Math.min(next * 1000 - Date.now(), 2_147_483_647))
  }

  private flush() {
    void this.index.flush().catch(this.cacheError)
  }

  private cacheError = () => {
    if (this.run) this.setState({error: "The browser could not read or save all cached data."})
  }

  private setState(patch: Partial<DirectorySnapshot>) {
    this.state = {...this.state, ...patch}
    for (const listener of this.listeners) listener()
  }
}

export const directoryService = new DirectoryService()
