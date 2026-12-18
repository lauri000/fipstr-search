import {
  type FormEvent,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react"

import ExitDetails from "./ExitDetails"
import {groupSiteResults, PostSources, shortNpub, SiteCard} from "./OriginalPost"
import ResultRow, {Facts} from "./ResultRow"
import {authService} from "./lib/authService"
import {DEFAULT_RELAYS} from "./lib/defaultRelays"
import {directoryService} from "./lib/directoryService"
import {EXIT_RELAYS} from "./lib/exitAdvert"
import type {AuthRuntime, DirectoryRuntime, DirectorySearchResult, ResultKind} from "./lib/types"

type AppProps = {
  service?: DirectoryRuntime
  auth?: AuthRuntime
}

type FlashMessage = {
  target?: string
  tone: "error" | "success"
  text: string
}

const SEARCH_PARAM = "q"
const FILTERS = ["services", "exits", "nodes"] as const
const KIND_LABELS: Record<ResultKind, string> = {services: "Service", exits: "Exit", nodes: "Node"}

type ResultListProps = {
  results: ReturnType<typeof groupSiteResults>
  watchPost: DirectoryRuntime["watchPost"]
  isolated: boolean
  authenticated: boolean
  publishingTarget: string | null
  feedback: FlashMessage | null
  onReannounce: (result: DirectorySearchResult) => Promise<void>
  emptyText: string
}

type AnnouncementProps = Pick<ResultListProps, "authenticated" | "publishingTarget" | "onReannounce" | "feedback"> & {
  result: DirectorySearchResult
}

function Announcement({result, authenticated, publishingTarget, onReannounce, feedback}: AnnouncementProps) {
  const scopeId = useId()
  const pending = publishingTarget === result.id
  // A legacy service has no URL. Its primary fact identifies the matched
  // endpoint. Name the other endpoints that the same event publishes.
  const scope = result.announcementServices?.split(", ") ?? []
  const others = result.kind === "services" && !result.url
    ? scope.filter((service) => service !== result.services)
    : scope
  const label = !authenticated ? "Connect to announce" : result.announcedByViewer ? "Announce again" : "Re-announce"
  return (
    <>
      {result.announcementServices && (
        <p id={scopeId} className="announcement-scope">
          {others.length > 0 && others.length < scope.length
            ? `Re-announces this service and ${others.join(", ")}`
            : `Original listing to re-announce · ${result.announcementServices}`}
        </p>
      )}
      <button
        type="button"
        className="row-button"
        aria-describedby={result.announcementServices ? scopeId : undefined}
        disabled={publishingTarget !== null}
        onClick={() => void onReannounce(result)}
      >
        {pending ? "Publishing..." : label}
      </button>
      {feedback?.target === result.id && (
        <p role="status" className={`status--${feedback.tone}`}>{feedback.text}</p>
      )}
    </>
  )
}

// The summary and the search badges repeat these fields. Keep transport names
// consistent so an endpoint in both a human and an overlay advert appears once.
function endpointFacts(result: DirectorySearchResult) {
  const endpoints = [...result.transports.split(", "), ...result.overlayEndpoints.split(" · ")]
    .map((item) => item.replace(/^\S+/, (name) => name.toUpperCase()))
  const capabilities = result.badges.filter((badge) => ["udp", "tcp", "tor", "nat", "stun"].includes(badge))
    .map((badge) => badge.toUpperCase())
    .filter((name) => !endpoints.some((item) => item.startsWith(name + " ") || item.endsWith(" " + name)))

  const scope = result.announcementServices?.split(", ") ?? []
  if (result.kind === "nodes") {
    const services = result.services.split(", ").filter((service) => !scope.includes(service))
    return [...services, ...endpoints, ...capabilities]
  }
  if (!result.url) return [result.services, ...endpoints]
  // The URL already includes the scheme, port and path. Keep a separate
  // service label such as "Chat" in "Chat (wss):443/feed".
  const marker = ` (${result.protocol}):`
  const label = result.services.includes(marker) ? result.services.split(marker)[0] : ""
  return [label !== result.title && !scope.includes(result.services) ? label : "", ...endpoints]
}

function DirectoryRow(props: AnnouncementProps & Pick<ResultListProps, "watchPost" | "isolated">) {
  const {result, watchPost, isolated} = props
  const {title, host, npub, announcementCount, badges, announcementServices} = result
  const address = result.kind === "services" && result.url ? result.url : host
  const generatedTitle = result.postSources?.length && title === `${result.protocol.toUpperCase()} service`
  const name = title === npub || title === host || generatedTitle ? undefined : title
  const source = [
    announcementCount ? `${announcementCount} announcer${announcementCount === 1 ? "" : "s"}` : "",
    badges.includes("owner-signed announcement") ? "Owner signed" : "",
    badges.includes("self-advert") ? "Self-advert" : "",
    result.announcedByViewer ? "You announced this" : "",
  ]
  const action = result.canReannounce && <Announcement {...props} />
  return (
    <ResultRow label={KIND_LABELS[result.kind]} source={source}
      name={name} address={address}
      action={!announcementServices && action}>
      <Facts items={endpointFacts(result)} />
      {announcementServices && action && <div className="result-bar">{action}</div>}
      <PostSources sources={result.postSources} watchPost={watchPost} isolated={isolated} />
    </ResultRow>
  )
}

const ResultList = memo(function ResultList({results, emptyText, ...options}: ResultListProps) {
  return (
    <section className="results" aria-label="Search results">
      {results.length ? (
        <ol className="result-list" role="list">
          {results.map((result) => (
            <li key={result.id}>
              {"urls" in result ? (
                <SiteCard site={result} watchPost={options.watchPost} isolated={options.isolated} />
              ) : result.exit ? (
                <ExitDetails exit={result.exit} npub={result.npub} />
              ) : (
                <DirectoryRow result={result} {...options} />
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty-state">{emptyText}</p>
      )}
    </section>
  )
})

function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return "Unknown publishing error"
}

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
    <svg aria-hidden="true" className="auth-corner__icon" fill="none" viewBox="0 0 24 24">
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
    <svg aria-hidden="true" className="auth-corner__icon" fill="none" viewBox="0 0 24 24">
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

function LogoutIcon() {
  return (
    <svg aria-hidden="true" className="auth-corner__icon" fill="none" viewBox="0 0 24 24">
      <path
        d="M10 6H6.75A1.75 1.75 0 0 0 5 7.75v8.5C5 17.22 5.78 18 6.75 18H10M14 8l4 4-4 4M18 12H9"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
      />
    </svg>
  )
}

export default function App({service = directoryService, auth = authService}: AppProps) {
  const [view, setView] = useState<"search" | "settings">("search")
  const [kinds, setKinds] = useState<ResultKind[]>([])
  const [query, setQuery] = useState(readQueryFromLocation)
  const [relayDraft, setRelayDraft] = useState("")
  const [expanded, setExpanded] = useState(false)
  const [savingRelays, setSavingRelays] = useState(false)
  const [publishingTarget, setPublishingTarget] = useState<string | null>(null)
  const [flashMessage, setFlashMessage] = useState<FlashMessage | null>(null)
  const authLabelId = useId()

  const snapshot = useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot)
  const authSnapshot = useSyncExternalStore(auth.subscribe, auth.getSnapshot, auth.getSnapshot)
  const deferredQuery = useDeferredValue(query)
  const trimmedQuery = deferredQuery.trim()
  const results = useMemo(
    // A restart replaces the index and its post subscriptions after hydration.
    () => view === "search" && snapshot.hydrated
      ? groupSiteResults(service.search(trimmedQuery, authSnapshot.pubkey, kinds))
      : [],
    // Progress reports alone do not change the local search results.
    [service, snapshot.revision, snapshot.hydrated, trimmedQuery, authSnapshot.pubkey, kinds, view],
  )

  useEffect(() => {
    const stop = service.start()
    return stop
  }, [service])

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

  async function handleExtensionLogin() {
    setFlashMessage(null)
    await auth.connectWithExtension()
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

  function handleLogout() {
    auth.logout()
    setFlashMessage(null)
  }

  const handleReannounce = useCallback(async (result: DirectorySearchResult) => {
    if (authSnapshot.status !== "authenticated") {
      setFlashMessage({
        target: result.id,
        tone: "error",
        text: "Select “nostr extension” at the top of the page. Then return here to announce.",
      })
      return
    }

    const signer = auth.getSigner()

    if (!signer) {
      setFlashMessage({
        target: result.id,
        tone: "error",
        text: "Your signer session is no longer available. Log in again.",
      })
      return
    }

    setPublishingTarget(result.id)
    setFlashMessage(null)

    try {
      await service.reannounce(result.id, signer)
      setFlashMessage({
        target: result.id,
        tone: "success",
        text: "Published a re-announcement.",
      })
    } catch (error) {
      setFlashMessage({
        target: result.id,
        tone: "error",
        text: errorMessage(error),
      })
    } finally {
      setPublishingTarget(null)
    }
  }, [auth, authSnapshot.status, service])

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
        text: errorMessage(error),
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
      <div aria-labelledby={authLabelId} className="auth-corner" role="group">
        <span className="visually-hidden" id={authLabelId}>
          Extension login
        </span>
        {authSnapshot.status === "authenticated" ? (
          <div className="auth-corner__session">
            <p className="auth-corner__identity" title={authSnapshot.npub}>
              <span aria-hidden="true" className="auth-corner__status-dot" />
              <span className="auth-corner__identity-text">{shortNpub(authSnapshot.npub)}</span>
            </p>
            <button
              aria-label="Log out"
              className="auth-corner__button auth-corner__button--secondary auth-corner__button--icon"
              onClick={handleLogout}
              type="button"
            >
              <LogoutIcon />
            </button>
          </div>
        ) : (
          <button
            aria-label="Connect nostr extension"
            className="auth-corner__button"
            disabled={authSnapshot.status === "authenticating"}
            onClick={handleExtensionLogin}
            type="button"
          >
            {authSnapshot.status === "authenticating" ? "Connecting..." : "nostr extension"}
          </button>
        )}
        <button
          aria-label={view === "settings" ? "Close settings" : "Open settings"}
          className="auth-corner__button auth-corner__button--secondary auth-corner__button--icon"
          disabled={view === "search" && !snapshot.hydrated}
          onClick={view === "settings" ? handleCloseSettings : handleOpenSettings}
          type="button"
        >
          {view === "settings" ? <BackIcon /> : <SettingsIcon />}
        </button>
      </div>
      {view === "settings" ? (
        <section className="settings-shell" aria-label="Relay settings">
          <h1 className="brand brand--settings">Relay Settings</h1>
          <form className="settings-form" onSubmit={handleRelaySave}>
            <section className="settings-section">
              <h2>Publication</h2>
              <p id="relay-help">{snapshot.isolated
                ? "A relay override is active. All reads and publications use this relay."
                : "Only these relays receive your announcements. Enter one relay URL per line."}</p>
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
            {flashMessage && !flashMessage.target && <p role="status" className={`status status--${flashMessage.tone}`}>{flashMessage.text}</p>}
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
            {authSnapshot.error && <p className="status--error">{authSnapshot.error}</p>}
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
              Search FIPS discovery announcements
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
              {loading && !results.length ? "" : `${results.length} result${results.length === 1 ? "" : "s"}`}
            </p>
          </div>
          {snapshot.error ? <p className="status status--error">{snapshot.error}</p> : null}
          {authSnapshot.error ? <p className="status status--error">{authSnapshot.error}</p> : null}
          <ResultList
            results={results}
            watchPost={service.watchPost}
            isolated={!!snapshot.isolated}
            authenticated={authSnapshot.status === "authenticated"}
            publishingTarget={publishingTarget}
            feedback={flashMessage}
            onReannounce={handleReannounce}
            emptyText={emptyText}
          />
        </section>
      )}
    </main>
  )
}
