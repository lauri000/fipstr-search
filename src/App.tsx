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
  tone: "error" | "success"
  text: string
}

const SEARCH_PARAM = "q"
const FILTERS = ["services", "exits", "nodes"] as const
const KIND_LABELS: Record<ResultKind, string> = {services: "Service", exits: "Exit", nodes: "Node"}

function snippet(text: string, maxLength = 180) {
  if (text.length <= maxLength) {
    return text
  }

  return `${text.slice(0, maxLength).trimEnd()}...`
}

type ResultListProps = {
  results: ReturnType<typeof groupSiteResults>
  watchPost: DirectoryRuntime["watchPost"]
  isolated: boolean
  authenticated: boolean
  publishingTarget: string | null
  onReannounce: (result: DirectorySearchResult) => Promise<void>
  emptyText: string
}

const ResultList = memo(function ResultList({
  results, authenticated, publishingTarget, onReannounce, emptyText, watchPost, isolated,
}: ResultListProps) {
  return (
    <section className="results" aria-label="Search results">
      {results.length > 0 ? (
        results.map((result) => {
          if ("urls" in result) {
            return <SiteCard key={result.id} site={result} watchPost={watchPost} isolated={isolated} />
          }
          const announceLabel = result.canReannounce
            ? !authenticated
              ? "Connect to announce"
              : result.announcedByViewer
                ? "Announce again"
                : "Re-announce"
            : undefined
          const endpoint = result.kind === "services" ? result.url : undefined
          const webUrl = endpoint && /^https?:\/\//i.test(endpoint) ? endpoint : undefined
          const sourceLabel = result.canReannounce ? `${result.announcementCount} announced` : "self-advert"

          return (
            <article className="result-card" key={result.id}>
              <div className="result-card__header">
                <span className="result-card__kind">{KIND_LABELS[result.kind]}</span>
                <h2 className="result-card__title">
                  {webUrl ? (
                    <a className="result-card__title-link" href={webUrl} rel="noreferrer">
                      {result.title}
                    </a>
                  ) : result.title}
                </h2>
                <p className="result-card__score">{sourceLabel}</p>
              </div>
              {webUrl ? (
                <a className="result-card__host" href={webUrl} rel="noreferrer">
                  {webUrl}
                </a>
              ) : (
                <span className="result-card__host">{result.exit ? result.npub : endpoint ?? result.host}</span>
              )}
              {result.summary ? (
                <p className="result-card__about">{result.exit ? result.summary : snippet(result.summary)}</p>
              ) : null}
              {result.badges.length > 0 ? (
                <div className="result-card__badges" aria-label="Result metadata">
                  {result.badges.map((badge) => (
                    <span className="result-card__badge" key={badge}>
                      {badge}
                    </span>
                  ))}
                </div>
              ) : null}
              <PostSources sources={result.postSources} watchPost={watchPost} isolated={isolated} />
              {result.announcementServices ? (
                <p className="result-card__about">Original listing to re-announce · {result.announcementServices}</p>
              ) : null}
              {result.canReannounce ? (
                <div className="result-card__footer">
                  {result.announcedByViewer ? <p className="result-card__viewer-badge">You announced this</p> : <span />}
                  <button
                    className="announce-button"
                    disabled={publishingTarget === result.id}
                    onClick={() => void onReannounce(result)}
                    type="button"
                  >
                    {publishingTarget === result.id ? "Publishing..." : announceLabel}
                  </button>
                </div>
              ) : null}
              {result.exit ? <ExitDetails exit={result.exit} npub={result.npub} /> : null}
            </article>
          )
        })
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
        tone: "error",
        text: "Connect your browser extension before re-announcing a node.",
      })
      return
    }

    const signer = auth.getSigner()

    if (!signer) {
      setFlashMessage({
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
        tone: "success",
        text: `Published a re-announcement for ${shortNpub(result.npub)}.`,
      })
    } catch (error) {
      setFlashMessage({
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
            aria-label="Connect browser extension"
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
          <p className="brand brand--settings">Relay Settings</p>
          <p className="settings-copy">{snapshot.isolated
            ? "A relay override is active. All reads and publications use this relay."
            : "Use one relay URL per line. Only these relays receive your announcements."}</p>
          {!snapshot.isolated ? (
            <p className="status">
              The directory also reads relay.damus.io, nos.lol and offchain.pub. It searches search.nos.today and relay.ditto.pub for “.fips”. Your searches stay in this browser.
            </p>
          ) : null}
          <form className="settings-form" onSubmit={handleRelaySave}>
            <label className="visually-hidden" htmlFor="relay-list">
              Relay list
            </label>
            <textarea
              className="relay-textarea"
              id="relay-list"
              onChange={(event) => setRelayDraft(event.target.value)}
              readOnly={snapshot.isolated}
              spellCheck={false}
              value={relayDraft}
            />
            {!snapshot.isolated && <>
              <label className="settings-copy">
                <input type="checkbox" checked={expanded} onChange={(event) => setExpanded(event.target.checked)} />
                {" "}Expand discovery to public relays
              </label>
              <p className="status">
                This option uses relay monitors and publisher relay lists. Many more relays can see your IP address.
              </p>
              <div className="settings-actions">
                <button className="settings-button settings-button--secondary" onClick={handleResetRelays} type="button">
                  Reset defaults
                </button>
                <button className="settings-button" disabled={savingRelays} type="submit">
                  {savingRelays ? "Saving..." : "Save relays"}
                </button>
              </div>
            </>}
          </form>
          {snapshot.progress && <p className="status">
            {snapshot.progress.live} live relays
            {snapshot.expanded && ` · ${snapshot.progress.candidates} candidates · ${snapshot.progress.checked} checked · ${snapshot.progress.responsive} responded`}
          </p>}
          {!snapshot.isolated ? (
            <p className="status">
              Exit discovery also checks {EXIT_RELAYS.map((relay) => new URL(relay).hostname).join(", ")}.
            </p>
          ) : null}
          {snapshot.error ? <p className="status status--error">{snapshot.error}</p> : null}
          {authSnapshot.error ? <p className="status status--error">{authSnapshot.error}</p> : null}
          {flashMessage ? <p className={`status ${flashMessage.tone === "error" ? "status--error" : "status--success"}`}>{flashMessage.text}</p> : null}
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
          {flashMessage ? <p className={`status ${flashMessage.tone === "error" ? "status--error" : "status--success"}`}>{flashMessage.text}</p> : null}
          <ResultList
            results={results}
            watchPost={service.watchPost}
            isolated={!!snapshot.isolated}
            authenticated={authSnapshot.status === "authenticated"}
            publishingTarget={publishingTarget}
            onReannounce={handleReannounce}
            emptyText={emptyText}
          />
        </section>
      )}
    </main>
  )
}
