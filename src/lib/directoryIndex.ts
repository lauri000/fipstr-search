import type {Event} from "nostr-tools"

import {saveDirectoryState} from "./db"
import {DirectoryRecords} from "./directoryRecords"
import {buildListing, listingsFor, toSearchDocument, type ListingSources} from "./normalize"
import {PostDetailsStore} from "./postDetails"
import {buildSearchIndex, searchDirectory} from "./search"
import type {AnnouncementRecord, DirectoryEntry, DirectorySearchResult, Revision, SearchFilter} from "./types"

// A replacement can change several services. Update the union of the old and new IDs.
export class DirectoryIndex {
  readonly records: DirectoryRecords
  readonly posts = new PostDetailsStore()
  readonly entries = new Map<string, DirectoryEntry>()
  revision = 0

  private readonly index = buildSearchIndex()
  private readonly sources = new Map<string, ListingSources>()
  private readonly touched = new Set<string>()
  private dirty = new Set<string>()

  constructor(announcements: AnnouncementRecord[] = [], removed: Revision[] = []) {
    this.records = new DirectoryRecords(announcements, removed, (id, previous, next) => {
      this.dirty.add(id)
      if (previous) {
        if (previous.source === "post") this.posts.remove(previous.eventId)
        for (const key of listingsFor(previous).keys()) {
          this.sources.get(key)?.delete(previous)
          this.touched.add(key)
        }
      }
      if (next) this.attach(next)
    })

    for (const record of this.records.active.values()) this.attach(record)
    this.update()
    if (this.dirty.size) this.revision++
  }

  private attach(record: AnnouncementRecord) {
    if (record.source === "post") this.posts.register(record)
    for (const [key, service] of listingsFor(record)) {
      let sources = this.sources.get(key)
      if (!sources) {
        sources = new Map()
        this.sources.set(key, sources)
      }
      sources.set(record, service)
      this.touched.add(key)
    }
  }

  private update() {
    let added = 0
    for (const key of this.touched) {
      const previous = this.entries.get(key)
      if (previous) this.index.remove(toSearchDocument(previous))

      const sources = this.sources.get(key)
      if (!sources?.size) {
        this.sources.delete(key)
        this.entries.delete(key)
        continue
      }

      const entry = buildListing(key, sources)
      this.entries.set(key, entry)
      this.index.add(toSearchDocument(entry))
      if (!previous) added++
    }
    this.touched.clear()
    return added
  }

  /** Accept a verified event. Count new listing IDs, not relay copies or revisions. */
  ingest(event: Event): number {
    const changed = this.records.apply(event)
    // An event already indexed from Dexie still restores its in-memory text.
    if (event.kind === 1) this.posts.remember(event)
    if (!changed) return 0
    this.revision++
    return this.update()
  }

  expire(): void {
    if (!this.records.expire()) return
    this.revision++
    this.update()
  }

  nextExpiration() {
    return this.records.nextExpiration()
  }

  search(
    query: string,
    filter?: SearchFilter,
    ranks?: ReadonlyMap<string, number>,
  ): DirectorySearchResult[] {
    // Annotate copies after MiniSearch has ordered them. Keep scores out of the index.
    return searchDirectory(this.index, query, filter).map(({sourceCount, lastSeenAt, mention, ...result}) => {
      if (!ranks?.size || !result.postSources) return result
      result.postSources = result.postSources.map((post) => {
        const authorRank = ranks.get(post.authorPubkey)
        return authorRank === undefined ? post : {...post, authorRank}
      })
      return result
    })
  }

  async flush(): Promise<void> {
    if (!this.dirty.size) return
    const pending = this.dirty
    this.dirty = new Set()

    const records: AnnouncementRecord[] = []
    const removed: Revision[] = []
    const deleted: string[] = []
    for (const id of pending) {
      const record = this.records.active.get(id)
      const marker = this.records.removed.get(id)
      if (record) records.push(record)
      else if (marker) removed.push(marker)
      else deleted.push(id)
    }

    try {
      await saveDirectoryState(records, {lastSyncAt: Date.now(), removed}, deleted)
    } catch (error) {
      // Retry the latest values. A newer event can arrive during the write.
      for (const id of pending) this.dirty.add(id)
      throw error
    }
  }
}
