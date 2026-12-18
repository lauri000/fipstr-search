import * as nip19 from "nostr-tools/nip19"
import {type ReactNode, useEffect, useId, useMemo, useRef, useState} from "react"

import {isPublicHost} from "./lib/monitors"
import type {DirectoryRuntime, DirectorySearchResult, PostDetails, PostSource} from "./lib/types"
import {websiteMatches} from "./lib/websiteUrls"

type PostOptions = {watchPost: DirectoryRuntime["watchPost"]; isolated: boolean}
type MentionedSite = {id: string; urls: string[]; sources: Map<string, PostSource>}

// Use the highest ranked matching URL as the destination, even when the note
// only mentions files. A site root inferred from a URL might not serve anything.
export function groupSiteResults(results: DirectorySearchResult[]) {
  const rows: (DirectorySearchResult | MentionedSite)[] = []
  const sites = new Map<string, MentionedSite>()
  for (const result of results) {
    if (result.kind !== "services" || result.canReannounce || !result.postSources?.length || !result.url) {
      rows.push(result)
      continue
    }
    // A WebSocket path can identify a different relay on the same host.
    const id = /^https?:\/\//i.test(result.url) ? new URL(result.url).origin : result.id
    let site = sites.get(id)
    if (!site) {
      site = {id, urls: [], sources: new Map()}
      sites.set(id, site)
      rows.push(site)
    }
    site.urls.push(result.url)
    for (const source of result.postSources) site.sources.set(source.eventId, source)
  }
  return rows
}

export function shortNpub(npub?: string) {
  if (!npub || npub.length < 18) return npub ?? ""
  return `${npub.slice(0, 10)}…${npub.slice(-6)}`
}

function avatarUrl(value?: string) {
  if (!value || value.length > 2048) return
  try {
    const url = new URL(value)
    if (url.protocol === "https:" && !url.port && !url.username && !url.password && isPublicHost(url.hostname)) {
      return url.href
    }
  } catch {
    // Invalid profile images use the author's initials.
  }
}

function Avatar({name, picture}: {name: string; picture?: string}) {
  const [failed, setFailed] = useState<string>()
  const initials = name.startsWith("npub1")
    ? name.slice(5, 7)
    : name.split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join("")
  return (
    <span className="post-avatar" aria-hidden="true">
      {picture && picture !== failed ? (
        <img alt="" width="42" height="42" loading="lazy" decoding="async"
          referrerPolicy="no-referrer" src={picture} onError={() => setFailed(picture)} />
      ) : initials.toUpperCase()}
    </span>
  )
}

// Keep each address intact even if it wraps onto extra display lines.
function postPreview(content: string) {
  const lines = content.trim().split("\n", 5).join("\n").trimEnd()
  const excerpt = lines.replace(/^([\s\S]{320}\S*)[\s\S]*$/, "$1")
  return excerpt.length < content.trim().length ? excerpt + " …" : excerpt
}

// Only link validated HTTP(S) FIPS URLs. Never embed post media.
function postBody(content: string) {
  const body: ReactNode[] = []
  let offset = 0
  for (const {index, token, endpoint} of websiteMatches(content)) {
    body.push(content.slice(offset, index))
    if (endpoint.protocol === "http" || endpoint.protocol === "https") {
      body.push(<a key={index} href={token} rel="noreferrer">{token}</a>)
    } else body.push(token)
    offset = index + token.length
  }
  body.push(content.slice(offset))
  return body
}

function OriginalPost({source, watchPost, isolated}: PostOptions & {source: PostSource}) {
  const {eventId, authorPubkey, createdAt, owner} = source
  const [details, setDetails] = useState<PostDetails>({})
  const [full, setFull] = useState(false)
  const bodyId = useId()
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!watchPost) return
    const load = () => watchPost({eventId, authorPubkey, createdAt, owner}, setDetails)
    if (typeof IntersectionObserver === "undefined" || !element.current) return load()
    let stop: (() => void) | undefined
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        stop ??= load()
      } else {
        stop?.()
        stop = undefined
      }
    }, {rootMargin: "400px"})
    observer.observe(element.current)
    return () => { observer.disconnect(); stop?.() }
  }, [watchPost, eventId, authorPubkey, createdAt, owner])

  const npub = nip19.npubEncode(authorPubkey)
  const body = useMemo(() => {
    if (!details.content) return
    return full ? postBody(details.content) : postPreview(details.content)
  }, [details.content, full])
  const author = details.name || shortNpub(npub)
  const date = new Date(createdAt * 1000)
  return (
    <div className="original-post" ref={element}>
      <div className="post-byline">
        <Avatar name={author} picture={isolated ? undefined : avatarUrl(details.picture)} />
        <div>
          <div className="post-author">
            <strong dir="auto">{author}</strong>
            {details.name && <span title={npub}>{shortNpub(npub)}</span>}
          </div>
          <div className="post-meta">
            {Number.isFinite(date.getTime()) && (
              <time dateTime={date.toISOString()} title={date.toLocaleString()}>
                {date.toLocaleDateString(undefined, {day: "numeric", month: "short", year: "numeric"})}
              </time>
            )}
            <span>{owner ? "Owner-signed post" : "Community mention"}</span>
          </div>
        </div>
        {body && (
          <button type="button" className="post-toggle" aria-controls={bodyId} aria-expanded={full}
            onClick={() => setFull(!full)}>
            {full ? "Show less" : "Show full post"}
          </button>
        )}
      </div>
      {body && <div id={bodyId} className="post-text" dir="auto">{body}</div>}
    </div>
  )
}

// Keep the first post visible. Additional posts follow the search order, then
// the source order for each URL (most recent first).
export function PostSources({sources, ...options}: PostOptions & {sources?: PostSource[]}) {
  const [expanded, setExpanded] = useState(false)
  if (!sources?.length) return null
  const more = sources.length - 1
  return (
    <div className="post-sources">
      {(expanded ? sources : sources.slice(0, 1)).map((source) => (
        <OriginalPost key={source.eventId} source={source} {...options} />
      ))}
      {more > 0 && (
        <button type="button" className="post-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer posts" : `Show ${more} more post${more === 1 ? "" : "s"}`}
        </button>
      )}
    </div>
  )
}

export function SiteCard({site, ...options}: PostOptions & {site: MentionedSite}) {
  const [expanded, setExpanded] = useState(false)
  const url = site.urls[0]
  const web = /^https?:\/\//i.test(url)
  const more = site.urls.length - 1
  return (
    <article className="result-card">
      <div className="result-card__header">
        <span className="result-card__kind">{web ? "FIPS site" : "WebSocket"}</span>
        <h2 className="result-card__title site-title">
          {web ? (
            <a className="result-card__title-link" href={url} title={url} rel="noreferrer">{url}</a>
          ) : url}
        </h2>
        {more > 0 && (
          <button type="button" className="result-card__score site-links-toggle"
            aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Hide links" : `+${more} link${more === 1 ? "" : "s"}`}
          </button>
        )}
      </div>
      {expanded && more > 0 && (
        <ul className="site-links">
          {site.urls.slice(1).map((href) => (
            <li key={href}><a href={href} title={href} rel="noreferrer">{href}</a></li>
          ))}
        </ul>
      )}
      <PostSources sources={[...site.sources.values()]} {...options} />
    </article>
  )
}
