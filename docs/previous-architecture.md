# Directory design at cc1fa39

Read this model before you change the data path. See the [new design](architecture.md) for the changes.

## Components and data flow

```mermaid
flowchart LR
  App -->|start and settings| DirectoryService
  DirectoryService <-->|read and publish| SimplePool
  SimplePool <--> Relays
  DirectoryService <-->|load and replace all| Dexie
  DirectoryService -->|events| DirectoryRecords
  DirectoryRecords -->|all active records| Groups[Nodes and services]
  Groups --> MiniSearch
  App -->|local query| MiniSearch
  App -->|connect| AuthService
  AuthService <--> Extension[NIP-07]
  Extension -->|signed event| DirectoryService
  DirectoryService -->|snapshot| App
```

## Module dependencies

```mermaid
flowchart TD
  main --> React
  main --> App
  App --> authService
  App --> directoryService
  App --> ExitDetails
  App --> defaultRelays
  authService --> nostr-tools
  directoryService --> nostr-tools
  directoryService --> defaultRelays
  directoryService --> db
  db --> Dexie --> IndexedDB
  directoryService --> directoryRecords
  directoryRecords --> websiteUrls
  websiteUrls --> noble[Curves]
  websiteUrls --> nostr-tools
  directoryRecords --> normalize
  normalize --> nostr-tools
  normalize --> exitAdvert
  directoryService --> search
  search --> normalize
  search --> MiniSearch
  directoryService --> types
  types --> exitAdvert
```

## Relay life cycle

```mermaid
sequenceDiagram
  participant A as App
  participant D as DirectoryService
  participant B as Dexie
  participant P as SimplePool
  A->>D: start
  D->>B: load records and settings
  B-->>D: snapshot
  D-->>A: cached directory
  D->>P: four querySync calls
  Note over D,P: Wait for all four results
  P-->>D: event arrays or errors
  D->>P: subscribe again for each successful live feed
  P-->>D: history and live events
  A->>D: change settings
  D->>B: save settings
  D->>P: close live subscriptions
  Note over D,P: Earlier queries can continue until timeout
  D->>P: repeat initial queries
  A->>D: stop
  D->>P: close subscriptions and destroy pool
```

The pool reads five directory relays, five exit relays and two search relays. Some lists contain the same relay.
A search request uses the literal `.fips`. A separate subscription reads tagged posts.
The wait for all four results delays the first remote result. A second request can repeat history.
A relay can miss an event between the requests if the second history window excludes it.

## Event path

```mermaid
flowchart LR
  Wire --> Match[Filter and signature checks]
  Match --> Kind{Kind}
  Kind -->|1| URL[Validate URLs and discard post text]
  Kind -->|37195 or 30078| Order[Check address and revision]
  Order -->|old| Ignore
  Order -->|expired or withdrawn| Marker[Keep revision only]
  Order -->|current| Active
  URL --> Active
  Active -->|timer| Marker
  Active --> All[Rebuild all entries]
  All --> Index[Replace complete index]
  All --> Delay[Restart 150 ms timer]
  Delay --> Write[Clear and replace all rows]
  Marker --> Write
```

## State transitions

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Hydrating: start
  Hydrating --> Waiting: cache loaded
  Waiting --> Live: any fulfilled query
  Waiting --> Offline: all rejected
  Live --> Waiting: settings saved
  Offline --> Waiting: settings saved
  Waiting --> Waiting: settings saved
  Live --> Stopped: stop
  Waiting --> Stopped: stop
  Hydrating --> Stopped: stop
  Offline --> Stopped: stop
```

| Owner | States and events | Effects and invalid combinations |
| --- | --- | --- |
| DirectoryService | Start sets a flag. Cache completion starts the queries. Stop changes the generation. | A cache error can leave the app in the initial state. A saved relay list can override a test relay. |
| DirectoryService | A query can finish, fail or time out. A live subscription receives events until close. | A timeout can return an empty array. The status can show an active relay without a response. |
| SimplePool | A request opens a socket. A failure can start a retry. Destroy closes sockets. | The directory does not know which relay responded. A failed initial feed has no live subscription. |
| DirectoryService | Save writes the settings. Refresh changes the generation and closes the old subscriptions. | The generation rejects late results. It cannot cancel an outstanding query. A save during hydration can race with the cache read. |
| DirectoryRecords | A new address becomes active. A newer revision replaces it. Expiry or withdrawal removes the record. | An address must never have an active record and a removal marker together. A regular post has no replacement address. |
| DirectoryService | A change starts a delay. A second change restarts it. The timer or stop starts a transaction. | Continuous traffic can prevent a write. A small change causes a full rewrite. A failed write has no retry. |
| AuthService | Extension detection is separate from authentication. Connect requests a public key. An error or logout clears the signer. | An authenticated session must have a signer. A late connection can undo a logout. |
| App and DirectoryService | A click selects a record. The extension signs it. Verification permits publication. One acceptance gives success. | A change of relays during signing can change the destinations. A machine advert must never enter this path. |

The snapshot duplicates relay and node counts. The two maps and the index contain different views of the same entries.
The generation counter, flags and timers control independent operations in one class.
The next design must give each operation one owner.
