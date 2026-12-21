import Dexie, {type Table} from "dexie"

import {canRecover, isServiceAddress, SERVICE_ID} from "./serviceAdvert"
import {isDirectoryAddress, isRecordNewer, normalizeCachedAnnouncementRecord} from "./normalize"
import type {AnnouncementRecord, MetaRecord, Revision, SyncState} from "./types"

// Test takes precedence when both overrides are set, as in getDefaultRelays().
const DATABASE_SUFFIX = import.meta.env.VITE_USE_TEST_RELAY ? "-test" : import.meta.env.VITE_USE_LOCAL_RELAY ? "-local" : ""
const EXPANDED_META_KEY = "expanded"
export const SYNC_STATE_META_KEY = "sync-state"
export const RELAYS_META_KEY = "relays"

class DirectoryDatabase extends Dexie {
  announcements!: Table<AnnouncementRecord, string>
  meta!: Table<MetaRecord, string>
  revisions!: Table<Revision, string>

  constructor() {
    super("fips-node-search-discovery" + DATABASE_SUFFIX)

    this.version(1).stores({
      profiles: "&pubkey, createdAt, npub",
      meta: "&key",
    })

    this.version(2).stores({
      announcements: "&id, targetNpub, authorPubkey, createdAt",
      nodes: "&npub, announcementCount, alias",
      meta: "&key",
    })

    this.version(3).stores({
      announcements: "&id, targetNpub, authorPubkey, createdAt",
      nodes: null,
      meta: "&key",
    })

    // Version 3 kept all withdrawal and expiration markers in one metadata row.
    this.version(4).stores({revisions: "&id"}).upgrade(async (tx) => {
      const meta = tx.table<MetaRecord, string>("meta")
      const sync = await meta.get(SYNC_STATE_META_KEY)
      const state = sync?.value as SyncState | undefined
      if (sync && state?.removed) {
        if (state.removed.length) await tx.table("revisions").bulkPut(state.removed)
        await meta.put({...sync, value: {lastSyncAt: state.lastSyncAt}})
      }
      await meta.delete("search-index")
    })

    // Earlier clients could store this address as a human record or a
    // removal. Neither proves that the list was examined by a v1 reader.
    this.version(5).stores({}).upgrade(async (tx) => {
      const records = tx.table<AnnouncementRecord & {tags?: string[][]}, string>("announcements")
      const markers = tx.table<Revision, string>("revisions")
      const winners = new Map<string, Revision>()
      const consider = ({id, eventId, createdAt}: Revision) => {
        if (!/^[0-9a-f]{64}$/.test(eventId) || !Number.isSafeInteger(createdAt)
          || createdAt < 0 || createdAt > Date.now() / 1000 + 600) return
        const current = winners.get(id)
        const candidate = {id, eventId, createdAt, revalidate: true}
        if (!current || isRecordNewer(candidate, current)) winners.set(id, candidate)
      }
      await markers.filter(row => isServiceAddress(row.id)).modify((row, ref) => {
        consider(row)
        Reflect.deleteProperty(ref, "value")
      })
      await records.filter(row => isServiceAddress(row.id) || (
        row.source !== "post" && row.source !== "exit"
        && (row.tags?.find(([key]) => key === "d")?.[1] ?? row.discriminator) === SERVICE_ID
      )).modify((row, ref) => {
        const id = isServiceAddress(row.id) ? row.id : `37195:${row.authorPubkey}:${SERVICE_ID}`
        if (isServiceAddress(id)) consider({...row, id})
        Reflect.deleteProperty(ref, "value")
      })
      await markers.bulkPut([...winners.values()])
    })

    // Run after v5 extracts owner revalidation markers from pre-v5 records.
    this.version(6).stores({}).upgrade(async (tx) => {
      await tx.table<AnnouncementRecord, string>("announcements")
        .filter(row => !normalizeCachedAnnouncementRecord(row)).delete()
      await tx.table<Revision, string>("revisions").filter(row => !isDirectoryAddress(row.id)).delete()
    })
  }
}

export const db = new DirectoryDatabase()

export async function loadDirectoryState() {
  return db.transaction("r", db.announcements, db.revisions, db.meta, async () => {
    const [announcements, removed, [sync, relays, expanded]] = await Promise.all([
      db.announcements.toArray(),
      db.revisions.toArray(),
      db.meta.bulkGet([SYNC_STATE_META_KEY, RELAYS_META_KEY, EXPANDED_META_KEY]),
    ])
    const state = sync?.value as SyncState | undefined
    return {
      announcements,
      syncState: removed.length ? {...state, removed} : state,
      relays: relays?.value as string[] | undefined,
      expanded: expanded?.value as boolean | undefined,
    }
  })
}

export async function saveDirectoryState(
  announcements: AnnouncementRecord[],
  {lastSyncAt, removed = []}: SyncState,
  deleted: string[] = [],
) {
  await db.transaction("rw", db.announcements, db.revisions, db.meta, async () => {
    // Another tab can have a newer winning revision. Only read the keys that changed.
    const keys = [...announcements, ...removed].map(({id}) => id)
    const [rows, markers] = await Promise.all([db.announcements.bulkGet(keys), db.revisions.bulkGet(keys)])
    const current = new Map<string, Revision>()
    for (const row of [...rows, ...markers]) if (row) current.set(row.id, row)
    // At equal revision the expiration marker wins, including for old cache formats.
    const active = announcements.filter((record) => {
      const cached = current.get(record.id)
      return !cached || isRecordNewer(record, cached) || canRecover(record, cached)
    })
    const expired = removed.filter((marker) => {
      const cached = current.get(marker.id)
      return !cached || isRecordNewer(marker, cached) || (!marker.revalidate && !isRecordNewer(cached, marker))
    })
    if (active.length) {
      await db.announcements.bulkPut(active)
      await db.revisions.bulkDelete(active.map(({id}) => id))
    }
    if (expired.length) await db.revisions.bulkPut(expired)
    if (deleted.length || expired.length) await db.announcements.bulkDelete([...deleted, ...expired.map(({id}) => id)])

    await db.meta.put({key: SYNC_STATE_META_KEY, value: {lastSyncAt}, updatedAt: Date.now()})
  })
}

export async function clearDirectoryState() {
  await db.transaction("rw", db.announcements, db.revisions, db.meta, async () => {
    await db.announcements.clear()
    await db.revisions.clear()
    await db.meta.clear()
  })
}

export async function saveRelaySettings(relays: string[], expanded?: boolean) {
  const updatedAt = Date.now()
  const settings: MetaRecord[] = [{key: RELAYS_META_KEY, value: relays, updatedAt}]
  if (expanded !== undefined) settings.push({key: EXPANDED_META_KEY, value: expanded, updatedAt})
  await db.transaction("rw", db.meta, async () => {
    await db.meta.bulkPut(settings)
  })
}
