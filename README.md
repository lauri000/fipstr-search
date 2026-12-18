# fipstr search

Browser-only search for FIPS services and nodes announced on Nostr.

## What It Does

- indexes discovery announcements and FIPS overlay adverts locally in the browser
- shows the full directory on load and lets you combine **Services**, **Exits** and **Nodes** filters. **All** clears the filters and keeps the search text
- groups services by target, protocol or service name, effective port and path
- with no search text, lists services and exits before nodes and ranks each group by distinct signing keys, then by the latest announcement, post or advert
- with search text, prioritizes exact names, npubs, hosts and URLs, then direct name, protocol, transport and capability matches. Text relevance and the browse order break ties
- links only explicit HTTP and HTTPS services, displaying other endpoints as text
- lets signed-in users re-announce human directory entries with a NIP-07 browser extension

Relay settings and the local search cache are stored in IndexedDB. MiniSearch runs locally.
New bookmarks and OpenSearch use a `#q=` URL fragment so searches stay out of HTTP requests. The app still reads legacy `?q=` bookmarks and converts them on load.
Search terms never enter Nostr filters. Outgoing service links omit the referrer.

## Event Format

The app reads two `kind: 37195` schemas.

### fipstr announcements

Human directory announcements use these tags:

- `["d", "<discriminator>"]`
- `["npub", "<fips-node-npub>"]`
- `["alias", "<node-alias>"]`
- `["service", "<name>", "<port>"]`
- `["transport", "<protocol>", "<addr>", "<port>"]`

Example:

```json
{
  "kind": 37195,
  "content": "",
  "tags": [
    ["d", "iris-client-main"],
    ["npub", "npub1..."],
    ["alias", "Iris Client"],
    ["service", "iris-client", "80"],
    ["transport", "udp", "65.108.194.165", "30001"]
  ]
}
```

Each `service` tag contributes a service. A name and port such as `iris-client` and `80` remain searchable without implying a website. An explicit protocol can be the name itself, as in `["service", "https", "8443", "/docs"]`. The app also accepts a separate protocol beside the port, as in `["service", "Chat", "wss", "8080", "/relay"]` or `["service", "Chat", "8080", "wss", "/relay"]`. These are directory conventions. The FIPS daemon advertises overlay endpoints separately.

An owner announcement takes display precedence for each matching service or node. Re-announcing copies the selected human record's original tags and content, which can include several services.

Addressable events follow [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md). The latest event per kind, author and first `d` value wins, with the lowest event ID breaking ties. [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md) expiry removes listings from the index and cache. The cache keeps revision identifiers so stale relay copies cannot revive replaced entries.

### Public website mentions

Startup and relay refresh run a bounded [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md) query for the literal `.fips` on `search.nos.today` and `relay.ditto.pub`. A separate kind 1 query and ongoing subscription use `#t=fips` on the configured directory relays. Each query asks for up to 500 results per relay. Local and test overrides keep both on the configured relays.

Only explicit HTTP, HTTPS, WS and WSS URLs with a valid [FIPS npub identity](https://github.com/jmcorgan/fips/blob/d455548737b3f76bb1d0cf0d7119204aee54b705/crates/fips-core/src/identity/encoding.rs#L22-L47) and a two-label `npub.fips` host are eligible. The directory preserves paths, queries and fragments. It treats an omitted port as the protocol default for grouping. It does not probe URLs, fetch previews, or connect to discovered WebSockets.

The cache keeps source IDs, authors and timestamps for matching public notes without retaining their full text. Each note expires independently. Only a signature from the host's public key earns an owner label. Community mentions do not raise the human announcement score or enable re-announcement.

### FIPS overlay adverts

Machine-authored FIPS daemon adverts use the event author as the node identity and follow the upstream FIPS overlay-advert schema documented in [jmcorgan/fips docs/reference/nostr-events.md](https://github.com/jmcorgan/fips/blob/master/docs/reference/nostr-events.md#kind-37195--overlay-advert).

Overlay adverts are searchable by npub, endpoint, transport, `nat`, `stun`, `tor`, relay URL, and protocol metadata. They are displayed as self-adverts and are not re-announced with browser keys.

### Exit services

The **Exits** filter lists active exits even with an empty search box. Discovery uses a separate read-only `kind: 30078`, `#d: ["fips-exit"]` filter on the five public relays from [Being found](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/docs/being-found.md). Local and test overrides keep discovery on the configured relays. The public exit feed never receives re-announcements.

The signer identifies the exit. The [v1 parser](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/payd/proto/src/lib.rs#L561-L607) defines the required version, access policy, expiration and paid terms. Displayed location, speed, uptime and pricing are the exit's claims. Base prices are millisatoshis per decimal GB and packages use satoshis. **Copy npub** copies the public identity. The app does not open tunnels or initiate payments.

## Commands

Install:

```bash
pnpm install
```

Run the dev server:

```bash
pnpm dev
```

Run against the local relay override:

```bash
VITE_USE_LOCAL_RELAY=true pnpm dev
```

Run against the test relay override:

```bash
VITE_USE_TEST_RELAY=true pnpm dev
```

Build:

```bash
pnpm build
```

Preview the production build:

```bash
pnpm preview
```

Run tests:

```bash
pnpm test
```
