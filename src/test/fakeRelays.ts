import {matchFilter} from "nostr-tools/filter"
import {verifyEvent, type Event} from "nostr-tools/pure"
import {concat, EMPTY, filter, of, Subject} from "rxjs"
import {vi} from "vitest"

import type {RelayClient} from "../lib/relayClient"

// Each relay repeats the history. Only live requests receive later events.
export function fakeRelays(history: Event[] = [], search: Event[] = []) {
  const updates = new Subject<Event>()
  const read = vi.fn<RelayClient["read"]>((_url, filters, live) => {
    const matches = (event: Event) => filters.some((f) => matchFilter(f, event)) && verifyEvent(event)
    const batch = filters.some((f) => f.search) ? search : history
    return concat(of(...batch.filter(matches), "EOSE" as const), live ? updates.pipe(filter(matches)) : EMPTY)
  })
  return {
    read,
    receive: (event: Event) => updates.next(event),
    publish: vi.fn<RelayClient["publish"]>().mockResolvedValue(undefined),
    backoff: () => 0,
    close: vi.fn(),
  }
}
