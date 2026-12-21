import {
  type FormEvent,
  memo,
  startTransition,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react"

import ExitDetails from "./ExitDetails"
import {groupSiteResults, PostLoader, type PostOptions, PostSources, SiteCard} from "./OriginalPost"
import ResultRow, {Facts} from "./ResultRow"
import {TrustControls, TrustSettings} from "./TrustControls"
import {DEFAULT_RELAYS} from "./lib/defaultRelays"
import {directoryService} from "./lib/directoryService"
import {EXIT_RELAYS} from "./lib/exitAdvert"
import {partitionTrustResults} from "./lib/trustResults"
import type {DirectoryRuntime, DirectorySearchResult, ResultKind} from "./lib/types"

type AppProps = {
  service?: DirectoryRuntime
}

type FlashMessage = {
  tone: "error" | "success"
  text: string
}

const SEARCH_PARAM = "q"
const FILTERS = ["services", "exits", "nodes"] as const
const KIND_LABELS: Record<ResultKind, string> = {services: "Service", exits: "Exit", nodes: "Node"}

type ResultListProps = PostOptions & {
  results: ReturnType<typeof groupSiteResults>
}

function overlayFacts(result: DirectorySearchResult) {
  const endpoints = result.overlayEndpoints.split(" · ")
    .map((item) => item.replace(/^\S+/, (name) => name.toUpperCase()))
  const capabilities = result.badges.filter((badge) => ["udp", "tcp", "tor", "nat", "stun"].includes(badge))
    .map((badge) => badge.toUpperCase())
    .filter((name) => !endpoints.some((item) => item.startsWith(name + " ") || item.endsWith(" " + name)))
  return [...endpoints, ...capabilities]
}

type DirectoryRowProps = PostOptions & {result: DirectorySearchResult}

function DirectoryRow({result, watchPost, isolated}: DirectoryRowProps) {
  const {host, ownerService: owner} = result
  const address = result.url ?? (owner ? `${host}:${owner.port}${owner.path ?? ""} · ${owner.protocol}` : host)
  const source = owner ? ["Owner signed"] : result.badges.includes("self-advert") ? ["Self-advert"] : []
  return (
    <ResultRow label={KIND_LABELS[result.kind]} source={source} name={owner?.name} address={address}>
      {owner?.description && <p className="service-description">{owner.description}</p>}
      {result.kind === "nodes" && <Facts items={overlayFacts(result)} />}
      <PostSources sources={result.postSources} watchPost={watchPost} isolated={isolated} />
    </ResultRow>
  )
}

const ResultList = memo(function ResultList({results, ...options}: ResultListProps) {
  return (
    <ol className="result-list" role="list">
      {results.map((result) => (
        <li key={result.id}>
          {"urls" in result ? (
            <SiteCard site={result} {...options} />
          ) : result.exit ? (
            <ExitDetails exit={result.exit} npub={result.npub} />
          ) : (
            <DirectoryRow result={result} {...options} />
          )}
        </li>
      ))}
    </ol>
  )
})

function readQueryFromLocation() {
  if (typeof window === "undefined") {
    return ""
  }

  const url = new URL(window.location.href)
  const fragment = new URLSearchParams(url.hash.slice(1))
  return fragment.get(SEARCH_PARAM) ?? url.searchParams.get(SEARCH_PARAM) ?? ""
}

function nextSearchUrl(query: string) {
  const url = new URL(window.location.href)
  // Legacy ?q= bookmarks still work. New queries stay in the fragment so
  // a reload or a request for a same-origin asset cannot send them.
  url.searchParams.delete(SEARCH_PARAM)
  const fragment = new URLSearchParams(url.hash.slice(1))
  if (query.trim()) fragment.set(SEARCH_PARAM, query.trim())
  else fragment.delete(SEARCH_PARAM)
  url.hash = fragment.toString()
  return `${url.pathname}${url.search}${url.hash}`
}

function SettingsIcon() {
  return (
    <svg aria-hidden="true" className="settings-toggle__icon" fill="none" viewBox="0 0 24 24">
      <path
        d="M10.34 3.2h3.32l.42 2.02c.43.14.84.31 1.23.51l1.78-1.05 2.35 2.35-1.05 1.78c.2.39.37.8.51 1.23l2.02.42v3.32l-2.02.42c-.14.43-.31.84-.51 1.23l1.05 1.78-2.35 2.35-1.78-1.05c-.39.2-.8.37-1.23.51l-.42 2.02h-3.32l-.42-2.02a8.13 8.13 0 0 1-1.23-.51l-1.78 1.05-2.35-2.35 1.05-1.78a8.13 8.13 0 0 1-.51-1.23l-2.02-.42v-3.32l2.02-.42c.14-.43.31-.84.51-1.23L4.68 7.03l2.35-2.35 1.78 1.05c.39-.2.8-.37 1.23-.51l.3-2.02ZM12 9.1a2.9 2.9 0 1 0 0 5.8 2.9 2.9 0 0 0 0-5.8Z"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
    </svg>
  )
}

function BackIcon() {
  return (
    <svg aria-hidden="true" className="settings-toggle__icon" fill="none" viewBox="0 0 24 24">
      <path
        d="M15 6l-6 6 6 6M9 12h10"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
    </svg>
  )
}

export default function App({service = directoryService}: AppProps) {
  const [view, setView] = useState<"search" | "settings">("search")
  const [kinds, setKinds] = useState<ResultKind[]>([])
  const [query, setQuery] = useState(readQueryFromLocation)
  const [showMore, setShowMore] = useState(false)
  const [relayDraft, setRelayDraft] = useState("")
  const [expanded, setExpanded] = useState(false)
  const [savingRelays, setSavingRelays] = useState(false)
  const [flashMessage, setFlashMessage] = useState<FlashMessage | null>(null)
  const moreId = useId()
  const moreDescriptionId = useId()

  const snapshot = useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot)
  const deferredQuery = useDeferredValue(query)
  const trimmedQuery = deferredQuery.trim()
  const results = useMemo(
    // A restart replaces the index and its post subscriptions after hydration.
    () => view === "search" && snapshot.hydrated
      ? groupSiteResults(service.search(trimmedQuery, kinds))
      : [],
    // Progress reports alone do not change the local search results.
    [service, snapshot.revision, snapshot.trust, snapshot.hydrated, trimmedQuery, kinds, view],
  )

  useEffect(() => {
    const stop = service.start()
    return stop
  }, [service])

  const trust = snapshot.trust
  const minimum = trust?.enabled && trust.state === "ready"
    ? trust.minimum : 0
  const {visible, more} = useMemo(() => partitionTrustResults(results, trimmedQuery, minimum),
    [results, trimmedQuery, minimum])
  const showingMore = showMore || visible.length === 0
  const displayed = visible.length + (showingMore ? more.length : 0)
  useEffect(() => {
    setShowMore(false)
  }, [trimmedQuery, kinds, trust?.minimum, trust?.enabled, trust?.viewer])

  useEffect(() => {
    function handlePopState() {
      startTransition(() => {
        setQuery((current) => {
          const next = readQueryFromLocation()
          return current === next ? current : next
        })
      })
    }

    window.addEventListener("popstate", handlePopState)
    window.addEventListener("hashchange", handlePopState)

    return () => {
      window.removeEventListener("popstate", handlePopState)
      window.removeEventListener("hashchange", handlePopState)
    }
  }, [])

  useEffect(() => {
    const nextUrl = nextSearchUrl(query)
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`

    if (currentUrl !== nextUrl) {
      window.history.replaceState(window.history.state, "", nextUrl)
    }
  }, [query])

  function toggleKind(kind: ResultKind) {
    setKinds((current) => {
      if (current.includes(kind)) return current.filter((value) => value !== kind)
      const next = [...current, kind]
      return next.length === FILTERS.length ? [] : next
    })
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
  }

  function handleOpenSettings() {
    setExpanded(!!snapshot.expanded)
    setRelayDraft(snapshot.relays.join("\n"))
    setFlashMessage(null)
    setView("settings")
  }

  function handleCloseSettings() {
    setRelayDraft(snapshot.relays.join("\n"))
    setFlashMessage(null)
    setView("search")
  }

  function handleResetRelays() {
    setExpanded(false)
    setRelayDraft(DEFAULT_RELAYS.join("\n"))
  }

  async function handleRelaySave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSavingRelays(true)
    setFlashMessage(null)

    const nextRelays = relayDraft
      .split(/\r?\n/u)
      .map((relay) => relay.trim())
      .filter(Boolean)

    try {
      await service.updateRelays(nextRelays, expanded)
      setRelayDraft(nextRelays.join("\n"))
      setFlashMessage({
        tone: "success",
        text: `Saved ${nextRelays.length} relay${nextRelays.length === 1 ? "" : "s"}.`,
      })
    } catch (error) {
      setFlashMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Could not save relays.",
      })
    } finally {
      setSavingRelays(false)
    }
  }

  const loading = !snapshot.hydrated || snapshot.syncing
  const emptyText = loading
    ? snapshot.status
    : !trimmedQuery && !kinds.length
      ? "No listings yet."
      : `No matching ${kinds.length === 1 ? kinds[0] : "results"}.`

  return (
    <main className={view === "search" ? "app app--search" : "app"}>
      <button
        aria-label={view === "settings" ? "Close settings" : "Open settings"}
        className="settings-toggle"
        disabled={view === "search" && !snapshot.hydrated}
        onClick={view === "settings" ? handleCloseSettings : handleOpenSettings}
        type="button"
      >
        {view === "settings" ? <BackIcon /> : <SettingsIcon />}
      </button>
      {view === "settings" ? (
        <section className="settings-shell" aria-label={trust ? "Settings" : "Relay settings"}>
          <h1 className="brand brand--settings">{trust ? "Settings" : "Relay Settings"}</h1>
          {trust && service.setTrust && (
            <TrustSettings trust={trust} onChange={service.setTrust} />
          )}
          <form className="settings-form" onSubmit={handleRelaySave}>
            <section className="settings-section">
              <h2>Configured relays</h2>
              <p id="relay-help">{snapshot.isolated
                ? "A relay override is active. The directory reads only from this relay."
                : "Enter one relay URL per line. The directory reads listings from these relays."}</p>
              <label htmlFor="relay-list">Relay list</label>
              <textarea
                className="relay-textarea"
                id="relay-list"
                aria-describedby="relay-help"
                onChange={(event) => setRelayDraft(event.target.value)}
                readOnly={snapshot.isolated}
                spellCheck={false}
                value={relayDraft}
              />
            </section>
            <section className="settings-section">
              <h2>Discovery</h2>
              {snapshot.isolated ? <p>Expanded discovery is off while the relay override is active.</p> : (
                <>
                  <p>The directory also reads relay.damus.io, nos.lol and offchain.pub.
                    It searches search.nos.today and relay.ditto.pub for “.fips”. Your searches stay in this browser.</p>
                  <p>Exit discovery also checks {EXIT_RELAYS.map((relay) => new URL(relay).hostname).join(", ")}.</p>
                  <div className="discovery-option">
                    <input type="checkbox" id="expand-discovery" checked={expanded} aria-describedby="discovery-privacy"
                      onChange={(event) => setExpanded(event.target.checked)} />
                    <label htmlFor="expand-discovery">Expand discovery to public relays</label>
                    <p id="discovery-privacy">
                      This option uses relay monitors and publisher relay lists. Many more relays can see your IP address.
                    </p>
                  </div>
                </>
              )}
            </section>
            {!snapshot.isolated && (
              <div className="settings-actions">
                <button className="settings-button settings-button--secondary" onClick={handleResetRelays} type="button">
                  Reset defaults
                </button>
                <button className="settings-button" disabled={savingRelays} type="submit">
                  {savingRelays ? "Saving..." : "Save relays"}
                </button>
              </div>
            )}
            {flashMessage && <p role="status" className={`status status--${flashMessage.tone}`}>{flashMessage.text}</p>}
          </form>
          <section className="settings-section">
            <h2>Status</h2>
            {snapshot.progress ? (
              <>
                <p>Live subscriptions · {snapshot.progress.live}</p>
                {snapshot.expanded && (
                  <p>{snapshot.progress.candidates} candidates · {snapshot.progress.checked} checked · {snapshot.progress.responsive} responded</p>
                )}
              </>
            ) : <p>{snapshot.status}</p>}
            {snapshot.error && <p className="status--error">{snapshot.error}</p>}
          </section>
        </section>
      ) : (
        <section className="search-shell" aria-label="Search FIPS services, exits and nodes">
          <p className="brand brand--wordmark">
            <img alt="" aria-hidden="true" className="brand__mark" src="/fipstr-mark.svg" />
            <span className="brand__label">fipstr</span>
            <span className="brand__pill">search</span>
          </p>
          <form className="search-form" onSubmit={handleSearchSubmit} role="search">
            <label className="visually-hidden" htmlFor="node-search">
              Search FIPS listings
            </label>
            <input
              id="node-search"
              autoComplete="off"
              autoFocus
              className="search-input"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search FIPS listings"
              type="search"
              value={query}
            />
          </form>
          <div className="filter-row">
            <div aria-label="Filter results" className="result-filters" role="group">
              <button aria-pressed={!kinds.length} onClick={() => setKinds([])} type="button">All</button>
              {FILTERS.map((kind) => (
                <button aria-pressed={kinds.includes(kind)} key={kind} onClick={() => toggleKind(kind)} type="button">
                  {KIND_LABELS[kind]}s
                </button>
              ))}
            </div>
            <p aria-live="polite" className="status result-count">
              {loading && !displayed ? "" : `${displayed} result${displayed === 1 ? "" : "s"}`}
            </p>
          </div>
          {trust && service.setTrust && <TrustControls trust={trust} onChange={service.setTrust} />}
          {snapshot.error ? <p className="status status--error">{snapshot.error}</p> : null}
          <section className="results" aria-label="Search results">
            {!displayed && <p className="empty-state">{emptyText}</p>}
            {visible.length > 0 && (
              <ResultList results={visible} watchPost={service.watchPost} isolated={!!snapshot.isolated} />
            )}
            {more.length > 0 && (
              <>
                <div className="trust-more">
                  <p id={moreDescriptionId}>{visible.length
                    ? `More services with source ranks below ${minimum}.`
                    : `All matches have source ranks below ${minimum}. Showing all results.`}</p>
                  {visible.length > 0 && (
                    <button className="row-button" type="button" aria-controls={moreId} aria-expanded={showingMore}
                      aria-describedby={moreDescriptionId} onClick={() => setShowMore(!showMore)}>
                      {showingMore ? "Show fewer results" : `Show ${more.length} more result${more.length === 1 ? "" : "s"}`}
                    </button>
                  )}
                </div>
                <div id={moreId} hidden={!showingMore}>
                  {showingMore && (
                    <PostLoader value={service.watchPost}>
                      <ResultList results={more} watchPost={service.watchCachedPost} isolated />
                    </PostLoader>
                  )}
                </div>
              </>
            )}
          </section>
        </section>
      )}
    </main>
  )
}
