# Directory design with Applesauce

Compare the [previous design](previous-architecture.md) and the [measurements](measurements.md).
The browser owns all data and connections. No server, worker or external search API is necessary.

## What changed

| Previous responsibility | Current owner and change |
| --- | --- |
| Make a query, wait for all responses and subscribe again | A single Applesauce subscription carries history and live updates. EOSE means end of stored events. |
| Check a generation number after each request | An RxJS subscription owns all work for one set of settings. Unsubscribe cancels the work. |
| Rebuild two maps and the full index after each event | DirectoryIndex changes only listings that used the old or new record. |
| Clear the database and save all records after a delay | Dexie writes changed IDs in one transaction. Each withdrawn address has a separate revision row. |
| Keep node and relay counts in the snapshot | The UI uses search results and counts from the current session. A progress update does not repeat the search. |
| Re-announce tagged directory entries from a browser extension | Search is read-only. The node publishes its own service list. |

There is one record store and one derived search index. The new scheduler adds relay evidence, visits and limited live subscriptions.
Discovery now owns the relay schedule. The application service only coordinates the cache and discovery sessions.

## Components and data flow

```mermaid
flowchart LR
  App --> DirectoryService
  DirectoryService -->|settings| Discovery
  DirectoryService -->|post authors| Trust
  Trust -->|provider and rank reads| RelayPool
  Trust -->|cached ranks| Dexie
  Discovery -->|bounded reads| RelayPool
  RelayPool <--> Relays
  Discovery -->|verified events| DirectoryIndex
  DirectoryIndex -->|record changes| Dexie
  DirectoryIndex -->|affected targets| MiniSearch
  App -->|local query| DirectoryIndex
  DirectoryService -->|snapshot| App
  Dexie -->|cache and revisions| DirectoryIndex
```

## Module dependencies

```mermaid
flowchart TD
  main --> React
  main --> App
  App --> ExitDetails
  App --> TrustControls
  App --> trustResults
  App --> directoryService
  directoryService --> db
  directoryService --> defaultRelays
  directoryService --> relayClient
  directoryService --> RxJS
  directoryService --> directoryIndex
  directoryService --> discovery
  directoryService --> trust
  trust --> relayClient
  trust --> db
  directoryIndex --> directoryRecords
  directoryIndex --> search --> MiniSearch
  directoryRecords --> normalize
  directoryIndex --> normalize
  directoryRecords --> Core
  directoryRecords --> websiteUrls
  websiteUrls --> noble[Curves]
  websiteUrls --> nostr-tools
  normalize --> serviceAdvert
  normalize --> exitAdvert
  directoryIndex --> db
  db --> Dexie --> IndexedDB
  discovery --> crawl
  discovery --> discoveryCache --> db
  discovery --> monitors
  monitors --> Common[Applesauce Common]
  discovery --> outboxes
  outboxes --> Core[Applesauce Core]
  discovery --> relayClient
  relayClient --> RxJS
  relayClient --> RelayPool
  relayClient --> RelayLiveness
  relayClient --> nostr-tools
  discovery --> RxJS
```

## Subscription life cycle

```mermaid
sequenceDiagram
  participant A as App
  participant D as DirectoryService
  participant S as Discovery
  participant P as RelayPool
  A->>D: start
  D->>D: restore cache and settings
  D->>S: start session
  S->>P: subscribe to bootstrap relays
  S->>P: search for the literal .fips
  D-->>A: cached directory without a network wait
  P-->>S: history, EOSE and live events
  S-->>D: incremental changes
  opt Expanded discovery
    S->>P: request monitor reports and known publisher lists
    S->>P: query eligible relays with six slots
    P-->>S: events and EOSE
    S->>P: release temporary connections
  end
  A->>D: save settings or stop
  D->>S: unsubscribe
  S->>P: cancel requests and close pool
```

## Event path

```mermaid
flowchart LR
  Wire --> Verify[Check limits, filter and signature]
  Verify -->|10166 and 30166| Monitors[Trusted reports]
  Verify -->|10002| Outboxes[Publisher write relays]
  Verify -->|1| Posts[Extract endpoints and sources]
  Verify -->|37195 and 30078| Address[Compare signed revisions]
  Posts --> Records[DirectoryRecords]
  Address --> Records
  Timer -->|expire| Records
  Records -->|old and new target| Groups[Change affected groups]
  Groups --> Index[One MiniSearch index]
  Records -->|changed IDs| Dexie
  Monitors --> Schedule
  Outboxes --> Schedule
```

## Session states

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Hydrating: start
  Hydrating --> Reading: loaded or cache error
  Reading --> Watching: initial responses or deadline
  Watching --> Reading: settings change
  Reading --> Reading: settings change
  Hydrating --> Stopped: stop
  Reading --> Stopped: stop
  Watching --> Stopped: stop
```

The snapshot indicates synchronization while any bootstrap feed awaits its first response.
An empty cache and a failed network are independent conditions.
The app can display the cache while all network requests fail.

## State ownership

| Owner | States and transitions | Effects and invalid combinations |
| --- | --- | --- |
| DirectoryService | Start loads records. Completion starts discovery. Stop cancels hydration or discovery. | An old result cannot start a stopped session. A cache error permits fixed reads. |
| DirectoryService | A save writes the relay list and the expansion option together. A change replaces the session. | The previous pool closes first. The index survives. |
| Discovery | Each bootstrap relay starts pending. EOSE makes it online. An error makes it offline. Retry can restore it. | A socket open alone cannot establish that the relay serves a filter. A partial response cannot advance a background cursor. |
| ApplesauceClient | An operation acquires a relay. Completion, error or cancellation releases it. | Operations share a socket. Release of the last operation removes the pool entry. Closing the client ends all exchanges. |
| Discovery | A candidate can be new, active, due later, overdue or ineligible. A successful visit can start a live subscription. | A busy URL cannot start a second background visit. Expiry prevents a new connection. A failed relay waits before retry. |
| DirectoryRecords | A valid new address becomes active. A newer event replaces or withdraws it. Expiry leaves a revision marker. | An address cannot be active and removed at the same time. A marker prevents an old event from returning. |
| DirectoryIndex | A change marks record IDs for a write. A transaction saves them. Failure returns them to the pending set. | Each write uses current records. A late write cannot replace a newer address revision in another tab. |

```mermaid
stateDiagram-v2
  [*] --> Eligible
  Eligible --> Reading: slot available
  Reading --> Waiting: EOSE
  Reading --> Watching: new listing and live slot
  Reading --> Backoff: failure
  Watching --> Waiting: lease ends or stream fails
  Waiting --> Eligible: revisit due
  Backoff --> Eligible: delay ends
  Watching --> Removed: evidence expires
  Eligible --> Removed: no valid evidence
  Removed --> Eligible: new evidence
  Reading --> [*]: stop
  Watching --> [*]: stop
```

## Relay policy

The app uses the configured relays plus the upstream FIPS and exit relays for live reads.
The five initial configured URLs overlap the exit and FIPS URLs. The default union contains nine live destinations.
The two original full-text relays receive separate temporary requests.
The original ten distinct URLs and `offchain.pub` give eleven fixed discovery destinations.

[Web of Trust](web-of-trust.md) uses the same relay pool for separate kind 10040 and 30382 reads.
By default it contacts `scores.brainstorm.world` when the directory has public post authors.
Selecting a personal provider also queries `relay.damus.io` and `nos.lol` for the public preference and can select a different score relay.
Scores annotate search results after sorting. The interface applies the minimum after grouping posts by site.

| Feed | Filter and initial history per relay |
| --- | --- |
| Overlay | Kind 37195 with `#d=fips-overlay-v1`, up to 500 events |
| Owner services | Kind 37195 with `#d=fips-services-v1`, up to 250 events in the same request |
| Exit | Kind 30078 with `#d=fips-exit`, up to 250 events |
| Tagged notes | Kind 1 with `#t=fips`, up to 500 events |
| Search | Kind 1 with the literal `.fips`, up to 500 events |

The fixed search repeats every 30 minutes. Initial history must finish within eight seconds.
An idle live feed reconnects after 15 minutes and a retry delay.
A retry uses the last complete cursor, with a two-minute overlap from the start of the request.
The first eligible visit after 24 hours requests a full bounded history.
An author filter always gets a bounded history because the author set can change.

### Monitor evidence

Every 30 minutes, the app requests two kind 10166 announcements from `relay.nostr.watch`.
It also requests up to 2,000 kind 30166 reports for each trusted key.
The [Applesauce example](https://github.com/hzrd149/applesauce/blob/040025bb4ade4d3abb05519b0ce53bb267acd3ac/apps/examples/src/examples/relay/remote-monitor-liveness.tsx#L39-L43) supplies the two keys in `monitors.ts`.
Both serve the same operator. Their reports can agree and still be wrong.

A positive report needs a valid signature and a readable public relay. The app checks the read time, network, relay type, accepted kinds and access requirements.
It also checks the NIP-11 information inside the report. It makes no separate HTTP request.
A fresh restriction from either monitor excludes the URL. A write restriction alone does not prevent reads.
A valid frequency limits freshness to three intervals or 24 hours, whichever is shorter.
The fallback is 24 hours. An expired report cannot authorize a visit. A missing announcement does not block all reports.

Automatic destinations must use WSS on port 443. The policy rejects credentials, queries, fragments, IP literals, internal names, special networks and common wildcard DNS services.
A browser cannot inspect the final DNS address. A public name can resolve to a private address.
Use the fixed feeds alone if this risk is unacceptable. Explicit user settings can include a local WS URL.

### Publisher evidence

Every ten seconds the scheduler can request a batch of up to 64 known signing keys from `relay.damus.io` and `nos.lol`.
After a successful kind 10002 lookup, the app waits six hours before the next request. If both lookups fail, the batch becomes eligible after one minute.
The app checks the author of each service list, overlay, exit or post.
The host mentioned in a post can have a different key.

The app accepts unmarked and write relay tags. It checks up to 256 tags and retains up to eight safe URLs per list.
Applesauce selects up to two additional destinations per author. It groups authors who use the same URL.
General reads already cover bootstrap and eligible monitor URLs. An outbox request includes up to 64 authors.
A shared outbox can serve two batches at once. The cache keeps the last 1,024 inserted or updated lists.
A relay list cannot override a current monitor restriction.
Kind 10050 and overlay `signalRelays` are for encrypted signaling. Neither supplies public discovery destinations.

### Visit schedule

The scheduler starts up to six background visits per second. It permits six active background URLs, including metadata and fixed searches.
Requests for the same URL can share a socket. An additional two productive public relays can stay live for 15 minutes.
These limits exclude the configured bootstrap feeds. Settings shows check counts for current candidates, including recent cached checks.

New and overdue candidates take alternate slots. The earliest due checks have priority.
A productive relay becomes eligible after 15 minutes. A relay with no contributions becomes eligible after two hours.
Failed visits wait one minute at first. The delay doubles to a maximum of six hours.
Applesauce local liveness can delay a visit further. A monitor report alone never counts as a successful visit.
Each check records start time, response, failures, cursor and new listing count. A duplicate or updated listing contributes zero.
The browser saves changed checks every five seconds and at stop. Startup keeps up to 6,500 checks from the last seven days.

## Record and resource limits

- Each frame can contain 131,072 text units. A socket can deliver up to 5,000 frames or 16,777,216 text units per eight-second interval.
- Each history request allows the requested count plus 32 events, up to 4,096. Repeated invalid messages end the request.
- Directory records allow 256 tags and 64 strings per tag. Content and tags together can contain 32,768 UTF-16 units.
- Each list of endpoints, services, URLs or overlay hints has a limit of 32 items.
- The directory accepts up to 20,000 record and revision keys. A new address can contain up to 512 UTF-16 units.
- At capacity, existing addresses still accept newer revisions. Oversized signed replacements can remove older data without storing the large payload.
- An address uses kind, signer and the first `d` value. The latest timestamp wins. The lowest ID breaks a tie.
- A kind 1 post contributes endpoints and provenance. The cache discards its text. Expiry removes the post without an address marker.

Directory changes trigger a UI update within a 75 ms reporting interval. Writes use 250 ms intervals while changes continue.
A single timer wakes the directory for the earliest expiry. It checks long intervals before the browser timer can wrap.
Version 4 moves old removal markers into keyed Dexie rows. It retains announcements and settings.
Local and test builds now have separate database names. Older shared records have no mode label. The public cache retains them.

## Owner services and cache upgrades

The first `d` tag selects the address. The owner route verifies the signed event before comparing revisions. It rejects creation times more than ten minutes ahead of the local clock. The parser checks the content byte limit, unique JSON keys, required tags, expiry and all entries. A winning invalid, empty or expired list leaves a revision marker. The overlay and exit addresses have independent lifetimes.

One active row holds the validated service list. The derived index changes the union of old and new destinations. The host comes from the author npub. The key also includes protocol, effective port and exact suffix. A missing web path means `/`.

**All** groups web results by origin only when posts are their sole source. **Mentions** groups all matching web links from kind 1 posts by origin. Both views use one MiniSearch document per endpoint. When an advert and a post share an endpoint, the index keeps the posted URL, distinct author count and latest post time separately so the advert cannot change the mention’s address or browse order.

Source ranking counts distinct signers. A node that also posts about its own service counts once. When a list expires or the owner withdraws it, matching public posts can still supply the URL.

Version 5 converts earlier service rows and removal markers at the reserved address into markers for revalidation. A verified event with the same ID and timestamp can recover the row once. The database uses the same exception when saving a recovered row. A stale tab cannot replace a newer winner. The first bounded service history read ignores an old cursor. Later reads use the normal cursor. The expiry timer also runs a check when the page resumes.

Version 6 drops tagged Fipstr announcements and their revision markers after version 5 has recovered the owner addresses. It preserves service lists, overlays, exits, public mentions and relay settings. On cache load and on live reads, unsupported addresses cannot consume the directory’s 20,000 slots. The reader checks the first `d` value even when a relay matched a later tag.

## Dependency decisions

| Package inspected | Decision |
| --- | --- |
| [applesauce-relay 7.3.0](https://www.npmjs.com/package/applesauce-relay/v/7.3.0) | RelayPool owns sockets. RelayLiveness supplies local delays. The app records success only after EOSE. |
| [applesauce-core 7.2.0](https://www.npmjs.com/package/applesauce-core/v/7.2.0) | Use address, expiration, URL, mailbox and selection helpers. These include getOutboxes, selectOptimalRelays and createOutboxMap. |
| [applesauce-common 7.1.3](https://www.npmjs.com/package/applesauce-common/v/7.1.3) | Use the relay discovery helpers behind RelayMonitor and RelayDiscovery. The app controls trust and freshness. |
| [rxjs 7.8.2](https://www.npmjs.com/package/rxjs/v/7.8.2) | Use subscriptions, time limits, retry and bounded reporting inside the data layer. React reads snapshots. |
| [applesauce-extra 7.5.1](https://www.npmjs.com/package/applesauce-extra/v/7.5.1) | RemoteMonitorRelayLiveness needs an event store and monitor timelines. The bounded report reader can use the existing pool and cache. |
| [applesauce-loaders 7.4.1](https://www.npmjs.com/package/applesauce-loaders/v/7.4.1) | A second loading policy would duplicate scheduling, deadlines and relay accounting. |
| [nostr-tools 2.26.0](https://www.npmjs.com/package/nostr-tools/v/2.26.0) | Use the same verifier as Applesauce. Retain NIP-19 identity conversion and filter checks. |

EventStore drops expired events. The directory needs the winning revision even for a withdrawal or an expired arrival.
It also needs several listings from one event, and it discards most post data.
A second store of complete events would duplicate these records. Dexie remains the persistent copy. MiniSearch is a derived index.

## Source checks

- [FIPS advert defaults](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/crates/fips/src/config/node.rs#L683-L689) and [FIPS event reference](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/docs/reference/nostr-events.md)
- [Exit relay defaults](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/payd/proto/src/lib.rs#L99-L106) and [exit discovery](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/docs/being-found.md)
- [Outbox routing](https://applesauce.build/features/relays/outbox.html), [relay monitoring](https://applesauce.build/features/relays/relay-monitoring.html), [remote liveness](https://applesauce.build/loading/relays/remote-monitor-liveness.html) and [local liveness](https://applesauce.build/loading/relays/local-liveness.html)
- [NIP-01](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/01.md), [NIP-11](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/11.md), [NIP-40](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/40.md), [NIP-50](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/50.md), [NIP-65](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/65.md), [NIP-66](https://github.com/nostr-protocol/nips/blob/6de9d2415411fbaf8f6fa808eb0332d643392479/66.md)
