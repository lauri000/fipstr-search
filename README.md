# fipstr search

Find public FIPS services, exits and nodes in a browser. The app reads Nostr events and builds a local MiniSearch index.
It uses Applesauce for relay connections. It needs no server process after the static build.

## Run locally

Use Node.js 22 and pnpm 9.15.0. Install the dependencies from the lockfile.

```bash
pnpm install --frozen-lockfile
pnpm dev --host 127.0.0.1
```

Open the loopback address that Vite shows. To verify the static build, run these commands.

```bash
pnpm test
pnpm build
pnpm preview --host 127.0.0.1
```

## Directory and privacy

- The directory shows all results at startup. Select **Services**, **Exits** and **Nodes** in any combination.
- Select **All** to clear the filters. The search text stays in the box.
- The directory groups endpoints by target, protocol or service name, effective port and path.
- Without search text, services and exits precede nodes. The directory uses distinct signers and then recency to rank results.
- With search text, exact names, npubs, hosts and URLs come first. Direct field matches, text relevance and browse order resolve ties.
- Only explicit HTTP and HTTPS services have links. The browser sends no referrer when you open a service link.
- The app never probes a FIPS endpoint. It never requests a preview, starts a tunnel or makes a payment.

The browser stores relay settings and records in IndexedDB. Search text stays in the browser.
New links and OpenSearch use the `#q=` fragment. The app converts old `?q=` bookmarks on load.
A server can see a legacy query in the initial HTTP request before this conversion. User queries never enter Nostr filters.

## Relay settings

The configured list controls both reads and publication. Only an explicit re-announcement can publish a human entry.
The browser requests a signature from a NIP-07 extension. Automatically discovered URLs never extend the publication list.

The app also reads the upstream FIPS and exit relays. These include `offchain.pub`.
It runs the fixed search `.fips` on `search.nos.today` and `relay.ditto.pub`.
These feeds operate without a relay monitor.

### Optional expanded discovery

Expanded discovery is off by default. Each additional relay can see your IP address and the requested filters.
The two relay-list lookup services can see which public authors the directory knows.

1. Open **Relay Settings**.
2. Select **Expand discovery to public relays**.
3. Select **Save relays**.

The app checks reports from two NIP-66 monitor keys. Both belong to the same operator.
It also requests public write relays for known signers through NIP-65.
Six background slots serve temporary requests. Up to two additional productive relays can stay live for 15 minutes.
Settings shows live feeds, eligible candidates, checks and responses. Recent checks include cached results.

To stop expanded discovery, clear the checkbox. Select **Save relays**.
The app closes the old connections and retains the local results. It makes no further automatic visits to the extra relays.

### Isolated relay modes

Use one command for each mode.

```bash
VITE_USE_LOCAL_RELAY=true pnpm dev --host 127.0.0.1
VITE_USE_TEST_RELAY=true pnpm dev --host 127.0.0.1
```

Local mode uses `ws://127.0.0.1:7777`. Test mode uses the public relay `wss://temp.iris.to/`.
Test mode takes precedence if both flags are set. Each mode has a separate cache.
All reads and publications use the selected override. The app disables relay edits and expanded discovery in these modes.

## Design and verification

- [Previous architecture and state models](docs/previous-architecture.md)
- [New architecture, relay policy and source references](docs/architecture.md)
- [Tests, public relay measurements and limitations](docs/measurements.md)

## Event Format

The app reads two schemas for kind 37195. It also reads kind 1 posts and kind 30078 exit advertisements.

### fipstr announcements

Human directory announcements use these tags.

- `["d", "<discriminator>"]`
- `["npub", "<fips-node-npub>"]`
- `["alias", "<node-alias>"]`
- `["service", "<name>", "<port>"]`
- `["transport", "<protocol>", "<addr>", "<port>"]`

This example advertises an application on port 80.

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

Each `service` tag contributes a service. A name and port such as `iris-client` and `80` remain searchable without implying a website. The service name can specify a protocol, as in `["service", "https", "8443", "/docs"]`. The protocol can precede or follow the port. The app accepts `["service", "Chat", "wss", "8080", "/relay"]` or `["service", "Chat", "8080", "wss", "/relay"]`. These are directory conventions. The FIPS daemon advertises overlay endpoints separately.

An owner announcement takes display precedence for each matching service or node. Re-announcing copies the selected human record's original tags and content, which can include several services.

Addressable events follow [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md). The latest event per kind, author and first `d` value wins. The lowest event ID breaks a tie. [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md) expiry removes listings from the index and cache. The cache keeps revision identifiers so stale relay copies cannot revive replaced entries.

### Public website mentions

The [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md) request uses the literal `.fips` at startup and every 30 minutes.
A separate kind 1 filter uses `#t=fips` for history and live updates.
Each filter requests up to 500 posts per relay. Expanded discovery also searches eligible relays that report NIP-50 support.

Only explicit HTTP, HTTPS, WS and WSS URLs with a valid [FIPS npub identity](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/crates/fips-core/src/identity/encoding.rs#L22-L47) and a two-label `npub.fips` host are eligible. The directory preserves paths, queries and fragments. It treats an omitted port as the protocol default for grouping. It does not probe URLs, fetch previews, or connect to discovered WebSockets.

For sites found in kind 1 notes, the results group HTTP and HTTPS links by scheme, host and effective port. The highest-ranked matching URL links to the original destination. Use the link count to see other matching paths. WebSocket endpoints and explicit service announcements keep their individual listings.

Each site or service with source posts shows the first post below its address. The preview shows up to five lines of the original text. Long addresses wrap in full. Select **Show full post** for the complete text and original FIPS links. A post appears once per site even if it mentions several files. Other posts are available below the preview. Search matches the indexed endpoints. The result count shows how many cards match after grouping.

The app keeps post text and signed kind 0 profile data in memory. For cards near the viewport, it batches missing post IDs on the search relays and author keys on `relay.damus.io` and `nos.lol`. It reuses the Applesauce relay pool and profile helpers. If the original is unavailable, the site address and the source byline remain visible. If a profile or picture is unavailable, it shows the shortened public key or initials.

Profile pictures load from external HTTPS hosts without a referrer. The image host can see your IP address. Local and test relay overrides disable external pictures and restrict reads to the selected relay.

The IndexedDB cache keeps source IDs, authors and timestamps for matching public notes without retaining their full text. Each note expires independently. Only a signature from the host's public key earns an owner label. Community mentions do not raise the human announcement score or enable re-announcement.

### FIPS overlay adverts

The FIPS daemon uses the event author as the node identity. See the [upstream overlay format](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/docs/reference/nostr-events.md).

Overlay adverts are searchable by npub, endpoint, transport, `nat`, `stun`, `tor`, relay URL, and protocol metadata. They are displayed as self-adverts and are not re-announced with browser keys.

### Exit services

The **Exits** filter lists active exits even with an empty search box. Discovery uses kind 30078 with `#d=fips-exit`. The fixed relay set includes the five public relays from [Being found](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/docs/being-found.md). Local and test overrides keep discovery on the configured relays. A relay receives a re-announcement only if the user configured it for publication.

The signer identifies the exit. The [v1 parser](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/payd/proto/src/lib.rs#L561-L607) defines the required version, access policy, expiration and paid terms. Displayed location, speed, uptime and pricing are the exit's claims. Base prices are millisatoshis per decimal GB and packages use satoshis. **Copy npub** copies the public identity. The app does not open tunnels or initiate payments.
