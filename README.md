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

- The directory opens on **All**. Select **Mentions**, **Exits** or **Nodes** to see one category at a time. Switching tabs keeps your search text.
- **Mentions** shows FIPS addresses shared in public kind 1 posts, including posts by the node owner. **All** also includes owner-signed service adverts, even when no post mentions them.
- The directory groups endpoints by target, protocol, effective port and path.
- Without search text, services and exits precede nodes. The directory uses distinct signers and then recency to rank results.
- With search text, exact names, npubs, hosts and URLs come first. Direct field matches, text relevance and browse order resolve ties.
- Only explicit HTTP and HTTPS services have links. The browser sends no referrer when you open a service link.
- The app never probes a FIPS endpoint. It never requests a preview, starts a tunnel or makes a payment.

The browser stores relay settings and records in IndexedDB. Search text stays in the browser.
New links and OpenSearch use the `#q=` fragment. The app converts old `?q=` bookmarks on load.
A server can see a legacy query in the initial HTTP request before this conversion. User queries never enter Nostr filters.

### Web of Trust

[Web of Trust](docs/web-of-trust.md) is on by default. When every author mentioning an address ranks below 10 out of 100, select **Show more** to see it.
Unknown ranks, exact addresses, owner-signed posts, nodes and exits stay visible. Owner adverts stay visible in **All**. In **Mentions**, only the posts count toward ranking. Change **Minimum rank** in **Settings** or switch Web of Trust off to stop lookups.

The shared score relay at `scores.brainstorm.world` sees your IP address and public post authors’ keys.
**Use my Nostr provider** optionally reads your public key from a browser extension for this page session. Lookup relays receive that key to find your public provider.

## Relay settings

Search is read-only. Add relays here to include their listings. The app never asks for a signature or publishes events.

The app also reads the upstream FIPS and exit relays. These include `offchain.pub`.
It runs the fixed search `.fips` on `search.nos.today` and `relay.ditto.pub`.
These feeds operate without a relay monitor.

### Expanded discovery

Expanded discovery is on by default. Search remembers your choice if you turn it off.
Each additional relay can see your IP address and the requested filters.
The two relay-list lookup services can see which public authors the directory knows.

The app checks reports from two NIP-66 monitor keys. Both belong to the same operator.
It also requests public write relays for known signers through NIP-65.
Six background slots serve temporary requests. Up to two additional productive relays can stay live for 15 minutes.
Settings shows live feeds, eligible candidates, checks and responses. Recent checks include cached results.

To stop expanded discovery, open **Settings**, clear **Expand discovery to public relays** and select **Save relays**.
The app closes the old connections and retains the local results. It makes no further automatic visits to the extra relays.

### Isolated relay modes

Use one command for each mode.

```bash
VITE_USE_LOCAL_RELAY=true pnpm dev --host 127.0.0.1
VITE_USE_TEST_RELAY=true pnpm dev --host 127.0.0.1
```

Local mode uses `ws://127.0.0.1:7777`. Test mode uses the public relay `wss://temp.iris.to/`.
Test mode takes precedence if both flags are set. Each mode has a separate cache.
All reads use the selected override. The app disables relay edits, expanded discovery and Web of Trust in these modes.

## Design and verification

- [Previous architecture and state models](docs/previous-architecture.md)
- [New architecture, relay policy and source references](docs/architecture.md)
- [Tests, public relay measurements and limitations](docs/measurements.md)

## Event Format

For kind 37195, the first `d` tag must be `fips-services-v1` or `fips-overlay-v1`. Search also reads kind 1 posts and kind 30078 exit adverts.

Search has retired the old Fipstr listings that used `npub`, `alias`, `service` and `transport` tags. The cache upgrade removes those listings and keeps your relay settings. Copies on relays are unaffected. To list a service, publish an owner service list from the node.

### Owner service lists

The proposed `fips-services-v1` address uses kind 37195. The verified event author supplies the npub for the FIPS host. A node can list up to 32 services without an overlay advert. See the [signed test events](src/test/services-v1.json).

The **Owner signed** label identifies a claim by the node key. It gives no assurance that a service is safe or online. Only HTTP and HTTPS addresses have links. Select other addresses as text. The application never probes a listed service.

Each publication replaces the complete list. An empty list withdraws all services. The maximum lifetime is 24 hours. An owner name and optional description apply only to the matching protocol, port and exact suffix. Independent posts remain after expiry or withdrawal.

For isolated development, use `VITE_USE_LOCAL_RELAY=true pnpm dev --host 127.0.0.1`. The optional `scripts/interop.cjs` test in the separate fips-services checkout starts its own loopback relay and browser.

Addressable events follow [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md). The latest event per kind, author and first `d` value wins. The lowest event ID breaks a tie. [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md) expiry removes listings from the index and cache. The cache keeps revision identifiers so stale relay copies cannot revive replaced entries.

### Public website mentions

The [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md) request uses the literal `.fips` at startup and every 30 minutes.
A separate kind 1 filter uses `#t=fips` for history and live updates.
Each filter requests up to 500 posts per relay. Expanded discovery also searches eligible relays that report NIP-50 support.

Only explicit HTTP, HTTPS, WS and WSS URLs with a valid [FIPS npub identity](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/crates/fips-core/src/identity/encoding.rs#L22-L47) and a two-label `npub.fips` host are eligible. The directory preserves paths, queries and fragments. It treats an omitted port as the protocol default for grouping. It does not probe URLs, fetch previews, or connect to discovered WebSockets.

**Mentions** groups HTTP and HTTPS links by scheme, host and effective port, including paths that also have a service advert. The highest-ranked matching URL links to the original destination. Use the link count to see other matching paths. WebSocket endpoints stay separate. In **All**, owner-listed services keep their own listings with any posts about that exact endpoint.

Each site or service with source posts shows the first post below its address. The preview shows up to five lines of the original text. Long addresses wrap in full. Select **Show full post** for the complete text and original FIPS links. A post appears once per site even if it mentions several files. Other posts are available below the preview. Search matches the indexed endpoints. The result count shows how many cards match after grouping.

The app keeps post text and signed kind 0 profile data in memory. For cards near the viewport, it batches missing post IDs on the search relays and author keys on `relay.damus.io` and `nos.lol`. It reuses the Applesauce relay pool and profile helpers. If the original is unavailable, the site address and the source byline remain visible. If a profile or picture is unavailable, it shows the shortened public key or initials.

Profile pictures load from external HTTPS hosts without a referrer. The image host can see your IP address. Local and test relay overrides disable external pictures and restrict reads to the selected relay.

The IndexedDB cache keeps source IDs, authors and timestamps for matching public notes without retaining their full text. Each note expires independently. Only a signature from the host's public key earns an owner label.

### FIPS overlay adverts

The FIPS daemon uses the event author as the node identity. See the [upstream overlay format](https://github.com/jmcorgan/fips/blob/6b9768fa80ab63b493563e629e112e233fdc75b1/docs/reference/nostr-events.md).

Overlay adverts are searchable by npub, endpoint, transport, `nat`, `stun`, `tor`, relay URL, and protocol metadata. They appear as self-adverts.

### Exit services

The **Exits** filter lists active exits even with an empty search box. Discovery uses kind 30078 with `#d=fips-exit`. The fixed relay set includes the five public relays from [Being found](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/docs/being-found.md). Local and test overrides keep discovery on the configured relays.

The signer identifies the exit. The [v1 parser](https://github.com/fr34aky/fips-exit/blob/3a3033d5cfe78621146e9a2e9bffc03b516a5670/payd/proto/src/lib.rs#L561-L607) defines the required version, access policy, expiration and paid terms. Displayed location, speed, uptime and pricing are the exit's claims. Base prices are millisatoshis per decimal GB and packages use satoshis. **Copy npub** copies the public identity. The app does not open tunnels or initiate payments.

## Roadmap

- [ ] **Show related details in Mentions.** Keep the address and kind 1 post together and add node details and any matching service advert. Look up the node by the address’s npub in the local index. Match adverts by npub, protocol, effective port and exact path, query and fragment. Keep the mention visible when either record is missing.
- [ ] **Add a Services tab** when the service that publishes owner adverts is released. Show each advertised address alongside its node details and any matching posts.
- [ ] **Design Web of Trust for nodes and services.** Social ranks describe post authors. Node identities need a separate trust model.
