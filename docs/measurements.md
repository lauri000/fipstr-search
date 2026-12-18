# Verification on 18 December 2026

The VPS used Node.js 22.24.0 and pnpm 9.15.0. The comparison used the same host and one process at a time.
The tests used the lockfile for each revision. A [read-only script](../scripts/measure.mjs) exercised the application service.
No test published an event to a relay.

## Tests and production build

| Check | Main at `cc1fa39` | Reviewed code at `724bccd` |
| --- | ---: | ---: |
| `pnpm test` | 71 passed in 12 files | 136 passed in 19 files |
| Test duration | 19.31 s | 17.67 s |
| `pnpm build` | Passed | Passed |
| JavaScript | 449,792 bytes | 529,663 bytes |
| JavaScript, gzip | 149.94 kB | 174.34 kB |
| CSS | 8,103 bytes | 8,103 bytes |
| CSS, gzip | 2.36 kB | 2.36 kB |

Vite reported a chunk above 500 kB. JavaScript increased by 79,871 bytes, or 24.40 kB with gzip.
The build uses one application chunk. It needs no separate runtime server.

Tests use fake sockets with the real Applesauce pool, controlled observables, fake timers, IndexedDB and React.
They check relay trust, request limits, retries, fairness, cancellation, publication scope, duplicate events, expiry, restoration and local search.
Tests also check old cache migration, stale browser tabs and changes to individual index documents and database rows.
Two independent reviews identified retry, expiry, list capacity and cache isolation defects. The suite includes tests for these corrections.

## Public relay measurements

Each run started with an empty database. Each had 45 seconds, 60 public IPv4 WebSocket attempts and a 32 MiB message limit.
The script allowed only REQ and CLOSE. It rejected private IP addresses in the Node DNS lookup.
The new runs used expanded discovery. The initial run preceded the review corrections.

| Measurement | Previous | Initial migration | Reviewed migration |
| --- | ---: | ---: | ---: |
| Fixed relay URLs | 10 | 11 | 11 |
| Additional eligible candidates at the end | 0 | 730 | 806 |
| Connection attempts permitted | 12 | 60 | 60 |
| Distinct URLs attempted | 10 | 58 | 60 |
| URLs that received a request | 8 | 55 | 57 |
| URLs that returned EOSE | 7 | 49 | 51 |
| REQ messages | 34 | 65 | 69 |
| Peak sockets, including opening and closing | 11 | 13 | 17 |
| First local result | 8.686 s | 0.439 s | 0.427 s |
| Unique services | 45 | 51 | 51 |
| HTTP or HTTPS endpoints within services | 38 | 43 | 43 |
| Services with public post evidence | 41 | 47 | 47 |
| Exits | 1 | 1 | 1 |
| Nodes | 213 | 305 | 317 |
| Listings exclusive to URLs outside the original ten | — | 0 | 1 |
| Listings exclusive to targeted outbox reads | — | 0 | 0 |
| Received text, bytes | 11,078,613 | 7,883,660 | 7,507,420 |
| Process CPU time | 21.841 s | 11.599 s | 14.406 s |
| Initial process memory, bytes | 77,815,808 | 95,993,856 | 99,155,968 |
| Peak sampled process memory, bytes | 193,122,304 | 174,878,720 | 179,040,256 |

A query counts only when the socket sends REQ. A response requires EOSE on at least one request.
The first result is the first directory notification with a nonempty local search.
Memory is the resident set size of the Node process, sampled every 100 ms. Text sizes exclude transport overhead.
The two service subsets overlap. An HTTP endpoint can also have post evidence.

### Reviewed run by source

| Source | Queried URLs | URLs with EOSE |
| --- | ---: | ---: |
| Original directory and exit URLs | 8 | 6 |
| Original search URLs | 2 | 1 |
| offchain.pub | 1 | 1 |
| Monitor feed | 1 | 1 |
| Additional publisher outboxes | 9 | 7 |
| Other public relays | 36 | 35 |

The script compares the source event IDs of each retained listing with the IDs received from each relay group.
A listing is exclusive only if the other group supplied none of its retained source IDs.
The increase of six services and 104 nodes cannot be attributed to expanded discovery.
Two original URLs received no request in the previous run. The new implementation also requests all three listing kinds on each bootstrap relay.
The original ten URLs supplied evidence for all except one retained listing in the reviewed run.
The measurement does not identify that listing's type. The sample gives no evidence of an exclusive outbox gain.

### Limits of the comparison

The script blocked 174 further connection attempts in the initial migration and 168 in the reviewed run.
The table excludes these attempts. The in-app check counter can include local failures.
The peak of 17 sockets includes bootstrap connections, background visits and live subscriptions.
The limit remains six. A larger limit would expose the client to more simultaneous traffic.

These are short sequential samples. Public data and network conditions changed between runs.
The test did not cover all eligible relays. It did not measure browser rendering, battery use or extension prompts.
Browser JavaScript cannot check the final DNS result as the Node script does.
The app stops discovery when the page closes. A browser can delay timers on a background tab.
A relay can truncate history or omit an event. No browser session can guarantee a complete directory.

## Repeat the comparison on the VPS

These commands contact public Nostr relays. Run them from the feature worktree.
Use a temporary export for the previous revision. The commands leave existing Git checkouts unchanged.

```bash
base=$(mktemp -d)
git archive cc1fa39 | tar -xf - -C "$base"
cp scripts/measure.mjs "$base/scripts/"
(
  cd "$base" || exit 1
  pnpm install --frozen-lockfile --ignore-scripts
  pnpm exec vite build --ssr scripts/measure.mjs --outDir dist/probe
  timeout 60s node dist/probe/measure.js
)
pnpm install --frozen-lockfile
pnpm exec vite build --ssr scripts/measure.mjs --outDir dist/probe
timeout 60s node dist/probe/measure.js
pnpm test
pnpm build
```

The SSR build creates a local Node module for the measurement. It starts no HTTP server.
The last production build replaces the temporary output in `dist`.
