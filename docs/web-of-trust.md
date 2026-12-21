# Web of Trust

Web of Trust uses NIP-85 author ranks to group services found in public posts. A rank describes an author. A low rank alone says nothing about whether a particular post is spam, and a mention can be critical of a service.

## Browse the directory

1. Open Search. Web of Trust starts on with a minimum rank of 10 out of 100. The directory appears before ranks arrive. The status shows the provider, minimum and number of ranked contributors.
2. Select **Show more** at the end of the list to see services below the minimum. **Show fewer results** closes the section.
3. In **Settings**, change **Minimum rank**. A minimum of 0 keeps the ranks visible and restores the original order. Turn **Web of Trust** off to stop rank lookups. The browser saves these two choices immediately.
4. To use a personal provider, select **Use my Nostr provider** in Settings. This requests only your public key from a Nostr extension. To clear the selection, choose **Use shared ranks**, switch off Web of Trust or reload the page. To change accounts, return to shared ranks and select your provider again.

The standard development and production builds include Web of Trust. Both [isolated relay modes](../README.md#isolated-relay-modes) disable it.

## What stays in the first list

The app applies the minimum after search, sorting and site grouping. It moves a service to the second list only if every contributing post author has a known rank strictly below the minimum. Both lists preserve their original relative order. A score of zero counts. Missing scores keep the whole card visible. The byline shows the author’s score when known.

Owner posts, exact npub, host and URL matches, nodes and exits stay visible. In **All**, owner service adverts also stay visible. If an owner list expires or the owner withdraws it, remaining posts still count independently. In **Mentions**, only the posts count, even when the owner advertises the same address.

If every match falls below the minimum the app opens the second list automatically. Turning the feature off, waiting for initial scores or losing the provider leaves all results accessible in their usual order.

Expanding the second list reads cached posts and skips remote avatars. **Load source post** explicitly requests a missing note and profile. Existing background discovery continues independently. No WoT action signs or publishes an event.

## Provider and privacy

The browser uses the existing Applesauce client and its event signature checks. By default it reads the signed kind 10040 preference of the pinned Brainstorm observer (`_@brainstorm.world`) from `wss://scores.brainstorm.world/`. The public `30382:rank` tag supplies the signing key. The shared relay must match the pinned relay. The browser accepts the newest usable kind 30382 record per contributor, with that signer, one matching `d` tag and one integer `rank` from 0 to 100. An expired or malformed replacement leaves the rank unknown.

When you select a personal provider, the app requests your public kind 10040 from `relay.damus.io`, `nos.lol` and `scores.brainstorm.world`. It uses the first supported public rank entry on the latest preference and checks the relay hint with the directory's public WSS rules. Without a usable public preference it uses Brainstorm. If every preference lookup fails, it shows all results. It never requests decryption of private preferences.

Lookup relays see your public key only when you request a personal provider. The score relay sees the visitor's IP address and public keys for directory contributors. The batches come from the directory independently of the current search. Search terms stay in the browser.

Search checks up to 1,024 contributors in sequential batches of 64. Additional contributors remain unscored. IndexedDB keeps separate shared and personal caches keyed by signer and relay. Scores last up to six hours and missing results up to 15 minutes. Event expiry takes precedence. Provider selection refreshes within an hour, or five minutes after partial responses. A failed batch clears the active ranks and retries after a minute. Disabling WoT, switching providers or reconnecting cancels outstanding rank reads. Local storage holds only the toggle and minimum for this feature.

## Kind 1 comparison on 21 December 2026

The sample contained 35 unique signed posts from 12 authors. Brainstorm scored 11 authors covering 34 posts. The app grouped 49 endpoints into 20 cards. The [anonymized fixture](../src/test/wot-baseline.json) preserves the ranks and relationships between authors, posts and links. The [regression test](../src/lib/trustRanking.test.ts) checks every integer minimum from 0 through 100.

| Minimum | First list | Under Show more | Total accessible |
| ---: | ---: | ---: | ---: |
| 0 or 5 | 20 | 0 | 20 |
| 10 or 20 | 18 | 2 | 20 |
| 50 or 80 | 17 | 3 | 20 |
| 100 | 1 | 19 | 20 |

At the default of 10, both cards under **Show more** came from the same author with rank 5. The card with an unscored source stayed visible even at 100. This sample measures the cost to discoverability. It contains no confirmed spam examples to measure a benefit. If every observed service needs to be visible immediately, use 5 or lower on this sample.

### Browser check on the original WoT branch

In an isolated Chromium profile, a replay of the signed posts with live Brainstorm reads showed the first card after 193 ms and the split after 2.39 seconds. The browser requested the shared provider once and all 12 contributors in one batch. Expanding the second list added zero requests and recovered all 20 addresses. A repeat with recorded signed responses checked a warm cache, provider failure, a simulated signed-in account and a 360 px viewport. The warm reload checked the provider and skipped the score batch. The simulated outage restored the full list.

These are single-run observations with a fixed set of posts, a cold rank cache and a CPU limit. They exclude discovering the posts on live relays. Live coverage and timing will vary.
