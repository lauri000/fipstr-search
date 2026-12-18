import {isEvent} from "applesauce-core/helpers/event"
import {normalizeURL} from "applesauce-core/helpers/url"
import {RelayLiveness, RelayPool, type Relay} from "applesauce-relay"
import {matchFilter, type Filter} from "nostr-tools/filter"
import {verifyEvent, type Event} from "nostr-tools/pure"
import {defer, finalize, firstValueFrom, Observable, ReplaySubject, takeUntil, tap, timeout} from "rxjs"

export interface RelayClient {
  read(url: string, filters: Filter[], live: boolean): Observable<Event | "EOSE">
  publish(relays: string[], event: Event): Promise<void>
  backoff(url: string): number
  close(): void
}

const EOSE_TIMEOUT = 8_000
const MAX_HISTORY = 4_096
const MAX_INVALID = 32
const MAX_HEALTH_RECORDS = 4_096

// NIP-50 servers vary in token handling. Only keep posts with the literal search string.
function matches(filters: Filter[], event: Event) {
  return filters.some((f) =>
    matchFilter(f, event) && (!f.search || event.content.toLowerCase().includes(f.search.toLowerCase())),
  )
}

// Bound all traffic before RxJS parses JSON, including notices and replies to unknown IDs.
// A socket can carry several concurrent requests, each with its own history limit.
class LimitedSocket extends WebSocket {
  constructor(url: string) {
    super(url)
    let start = Date.now()
    let frames = 0
    let characters = 0
    this.addEventListener("message", (frame) => {
      if (Date.now() - start >= EOSE_TIMEOUT) {
        start = Date.now()
        frames = 0
        characters = 0
      }
      const text = frame.data
      frames++
      if (typeof text === "string") characters += text.length
      if (typeof text !== "string" || text.length > 128 * 1024 || frames > 5_000 || characters > 16 * 1024 * 1024) {
        frame.stopImmediatePropagation()
        this.close(4000, "Relay traffic limit exceeded")
      }
    })
  }
}

export class ApplesauceClient implements RelayClient {
  private readonly pool = new RelayPool({WebSocket: LimitedSocket, keepAlive: 0, noticeLimit: 0})
  private readonly health = new RelayLiveness()
  private readonly stopped = new ReplaySubject<void>(1)
  private readonly users = new Map<Relay, number>()

  // Only a completed history proves that the relay serves this query. An open socket
  // or a NOTICE would count as success with automatic pool tracking.
  private record(url: string, success: boolean) {
    if (success) this.health.recordSuccess(url)
    else this.health.recordFailure(url)
    if (this.health.seen.size > MAX_HEALTH_RECORDS) this.health.reset(this.health.seen.values().next().value)
  }

  backoff(url: string) {
    return this.health.getBackoffRemaining(url)
  }

  // Reads and writes share a socket. Release the pool entry when the last operation ends.
  private withRelay<T>(url: string, use: (relay: Relay) => Observable<T>): Observable<T> {
    return defer(() => {
      const relay = this.pool.relay(url)
      this.users.set(relay, (this.users.get(relay) ?? 0) + 1)
      return defer(() => use(relay)).pipe(finalize(() => {
        const remaining = this.users.get(relay)! - 1
        if (remaining) this.users.set(relay, remaining)
        else {
          this.users.delete(relay)
          this.pool.remove(relay)
        }
      }))
    }).pipe(takeUntil(this.stopped))
  }

  read(url: string, filters: Filter[], live: boolean) {
    // Limit a relay that ignores the requested history size. Include a small margin for bad events.
    const requested = filters.reduce((sum, f) => sum + (f.limit ?? MAX_HISTORY), 0)
    const limit = Math.min(requested + MAX_INVALID, MAX_HISTORY)
    return this.withRelay(url, (relay) => {
      const messages = relay.subscription(filters, {reconnect: false, authRetries: 0})
      return new Observable<Event | "EOSE">((observer) => {
        let history = true
        let count = 0
        let invalid = 0
        const deadline = setTimeout(() => observer.error(new Error("Relay EOSE timeout")), EOSE_TIMEOUT)
        observer.add(() => clearTimeout(deadline))
        return messages.subscribe({
          next: (message) => {
            if (message === "EOSE") {
              if (!history) return
              clearTimeout(deadline)
              history = false
              this.record(url, true)
              observer.next(message)
              if (!live) observer.complete()
              return
            }
            if (history && ++count > limit) return observer.error(new Error("Relay history limit exceeded"))
            if (isEvent(message)) {
              if (!matches(filters, message)) return
              if (verifyEvent(message)) {
                invalid = 0
                observer.next(message)
                return
              }
            }
            if (++invalid > MAX_INVALID) observer.error(new Error("Too many invalid relay events"))
          },
          error: (error) => observer.error(error),
          complete: () => observer.error(new Error(history ? "Relay closed before EOSE" : "Relay subscription closed")),
        })
      }).pipe(tap({error: () => this.record(url, false)}))
    })
  }

  async publish(relays: string[], event: Event) {
    // event() is the single-attempt, cancellable exchange. It never authenticates.
    const targets = new Set(relays.map((url) => normalizeURL(url)))
    const replies = await Promise.allSettled([...targets].map((url) =>
      firstValueFrom(this.withRelay(url, (relay) => relay.event(event).pipe(timeout(4_500)))),
    ))
    if (!replies.some((reply) => reply.status === "fulfilled" && reply.value.ok === true)) {
      throw new Error("No configured relay accepted the event.")
    }
  }

  close() {
    this.stopped.next()
    this.stopped.complete()
    this.pool.close()
    this.health.reset()
    this.health.destroy()
  }
}
