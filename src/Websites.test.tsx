import {act, fireEvent, render, screen, within} from "@testing-library/react"
import {finalizeEvent, generateSecretKey, nip19} from "nostr-tools"
import {afterEach, describe, expect, it, vi} from "vitest"

import App from "./App"
import {DirectoryIndex} from "./lib/directoryIndex"
import type {DirectoryRuntime, DirectorySearchResult, PostDetails, PostSource} from "./lib/types"
import {signedServices} from "./test/adverts"

const owner = {
  eventId: "1".repeat(64), authorPubkey: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  createdAt: 1_715_000_000, owner: true,
}
const visitor = {eventId: "2".repeat(64), authorPubkey: "b".repeat(64), createdAt: 1_716_000_000, owner: false}
const npub = nip19.npubEncode(owner.authorPubkey)
const host = `${npub}.fips`
const ownerService = {
  name: "Relay", protocol: "wss", port: "9443", path: "/feed", signer: owner.authorPubkey,
  eventId: "3".repeat(64), createdAt: owner.createdAt, expiresAt: owner.createdAt + 86400,
}
const relay: DirectorySearchResult = {
  id: "relay", kind: "services", title: "Relay", alias: "", summary: "", services: "wss",
  npub, host, url: `wss://${host}:9443/feed`, protocol: "wss",
  overlayEndpoints: "", overlayRelays: "", capabilities: "",
  badges: ["community mention"], postSources: [visitor],
}

function showResults(results: DirectorySearchResult[], profiles: Record<string, PostDetails> = {}, isolated = false) {
  const snapshot = {status: "", hydrated: true, syncing: false, relayCount: 0, relays: [], isolated}
  const stop = vi.fn()
  const watchPost = vi.fn((source: PostSource, listener: (info: PostDetails) => void) => {
    listener(profiles[source.eventId] ?? {})
    return stop
  })
  const service: DirectoryRuntime = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    start: () => () => undefined,
    search: () => results,
    watchPost,
    updateRelays: vi.fn(),
  }
  const view = render(<App service={service} />)
  return {...view, stop, watchPost}
}

function endpoint(url: string, postSources: PostSource[] = [visitor]): DirectorySearchResult {
  const {hostname, protocol} = new URL(url)
  return {...relay, id: url, npub: hostname.slice(0, -5), host: hostname, url, protocol: protocol.slice(0, -1), postSources}
}

describe("website sources", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/")
    vi.unstubAllGlobals()
  })

  it("groups only the paths in a kind 1 post under Mentions while keeping owner adverts in All", () => {
    const index = new DirectoryIndex()
    const now = Math.floor(Date.now() / 1000)
    const advert = signedServices(generateSecretKey(), now, [
      {name: "Documentation", protocol: "https", port: 8443, path: "/docs"},
      {name: "Status", protocol: "https", port: 8443, path: "/status"},
    ])
    const origin = `https://${nip19.npubEncode(advert.pubkey)}.fips:8443`
    const content = `Read ${origin}/docs and ${origin}/guide`
    index.ingest(advert)
    index.ingest(finalizeEvent({kind: 1, created_at: now, tags: [], content}, generateSecretKey()))
    const snapshot = {status: "", hydrated: true, syncing: false, relays: [], isolated: true}
    render(<App service={{
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      start: () => () => {},
      search: (query, kind) => index.search(query, kind),
      watchPost: (source, listener) => index.posts.watch(source, listener, true),
      updateRelays: vi.fn(),
    }} />)

    fireEvent.click(screen.getByRole("button", {name: "Mentions"}))
    const card = within(screen.getByRole("article"))
    expect(card.getByText(content)).toBeVisible()
    expect(card.getByText("1 post")).toBeVisible()
    expect(card.queryByText("Owner signed")).not.toBeInTheDocument()
    fireEvent.click(card.getByRole("button", {name: "Show 1 more link"}))
    expect(card.getAllByRole("link").map(link => link.getAttribute("href")).sort())
      .toEqual([`${origin}/docs`, `${origin}/guide`])

    fireEvent.click(screen.getByRole("button", {name: "All"}))
    expect(screen.getByRole("article", {name: "Documentation"})).toHaveTextContent("Owner signed")
    expect(screen.getByRole("article", {name: "Status"})).toHaveTextContent("Owner signed")
  })

  it("keeps the matched site link and author byline available without a post body", () => {
    const url = `https://${host}:8443/guide?q=one#intro`
    showResults([endpoint(url)])
    const card = within(screen.getByRole("article"))
    const heading = card.getByRole("heading", {name: url})
    expect(within(heading).getByRole("link")).toHaveAttribute("href", url)
    const author = nip19.npubEncode(visitor.authorPubkey)
    expect(card.getByText(`${author.slice(0, 10)}…${author.slice(-6)}`)).toBeVisible()
    expect(card.getByText("Community mention")).toBeVisible()
    expect(card.queryByRole("button")).not.toBeInTheDocument()
    expect(card.getAllByRole("link")).toHaveLength(1)
  })

  it("watches only nearby posts, keeps the listener across renders and releases it on exit and unmount", () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    let notify!: (visible: boolean) => void
    vi.stubGlobal("IntersectionObserver", class {
      observe = observe
      disconnect = disconnect
      constructor(callback: (entries: {isIntersecting: boolean}[]) => void) {
        notify = (visible) => act(() => callback([{isIntersecting: visible}]))
      }
    })
    const {watchPost, stop, unmount} = showResults([relay], {[visitor.eventId]: {content: "A relay"}})
    expect(observe).toHaveBeenCalledOnce()
    expect(watchPost).not.toHaveBeenCalled()
    notify(true)
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "relay"}})
    notify(true)
    expect(watchPost).toHaveBeenCalledOnce()
    expect(screen.getByText("A relay")).toBeVisible()
    notify(false)
    expect(stop).toHaveBeenCalledOnce()
    notify(true)
    expect(watchPost).toHaveBeenCalledTimes(2)
    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it("uses the full URL once as the heading when a source post supplies a placeholder title", () => {
    const url = `https://${host}:8443/path/index.html?q=two#intro`
    showResults([{...endpoint(url), title: "HTTPS service", alias: "HTTPS service", services: "https:8443/path/index.html?q=two#intro"}])
    const row = screen.getByRole("article", {name: url})
    expect(within(row).getByRole("heading").textContent).toBe(url)
    expect(row.textContent?.split(url)).toHaveLength(2)
    expect(within(row).getByRole("link")).toHaveAttribute("href", url)
  })

  it("shows one site before the source post and expands 21 file links independently of the post", () => {
    const digest = "c".repeat(64)
    const urls = Array.from({length: 21}, (_, n) => `http://${host}/blossom/${n || digest}.md`)
    const content = "Books on FIPS\n\n" + urls.map((url, i) => `Book ${i}\n${url}`).join("\n\n")
    const picture = "https://cdn.nostr.build/portrait.jpg"
    const {watchPost, stop, unmount} = showResults(urls.map((url) => endpoint(url)), {
      [visitor.eventId]: {content, name: "Reader One", picture},
    })
    const article = screen.getByRole("article")
    const card = within(article)
    expect(screen.getByText("1 result")).toBeVisible()
    expect(card.getByText("FIPS site")).toBeVisible()
    const heading = card.getByRole("heading", {name: urls[0]})
    const link = within(heading).getByRole("link")
    expect(link).toHaveAttribute("href", urls[0])
    expect(link).toHaveAttribute("title", urls[0])
    expect(link).toHaveAttribute("rel", "noreferrer")
    expect(heading.compareDocumentPosition(card.getByText("Reader One")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(watchPost).toHaveBeenCalledOnce()
    expect(card.getByRole("time")).toHaveAttribute("datetime", new Date(visitor.createdAt * 1000).toISOString())
    const avatar = article.querySelector("img")!
    expect(avatar).toHaveAttribute("src", picture)
    expect(avatar).toHaveAttribute("referrerpolicy", "no-referrer")
    expect(avatar).toHaveAttribute("loading", "lazy")
    expect(avatar).not.toHaveAttribute("crossorigin")
    fireEvent.error(avatar)
    expect(card.getByText("RO")).toBeVisible()

    const expandPost = card.getByRole("button", {name: "Show full post", expanded: false})
    const body = document.getElementById(expandPost.getAttribute("aria-controls")!)!
    expect(body.compareDocumentPosition(expandPost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(body).toHaveTextContent("Books on FIPS")
    expect(body).toHaveTextContent(urls[0])
    expect(body).not.toHaveTextContent("Book 20")
    expect(within(body).queryByRole("link")).not.toBeInTheDocument()
    expect(card.getAllByRole("link")).toEqual([link])
    fireEvent.click(card.getByRole("button", {name: "Show 20 more links", expanded: false}))
    const more = within(card.getByRole("list")).getAllByRole("link")
    expect(more.map((anchor) => anchor.getAttribute("href"))).toEqual(urls.slice(1))
    expect(more.map((anchor) => anchor.textContent)).toEqual(urls.slice(1))
    expect(more.every((anchor) => anchor.getAttribute("rel") === "noreferrer")).toBe(true)
    expect(expandPost).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(card.getByRole("button", {name: "Hide links", expanded: true}))
    expect(card.queryByRole("list")).not.toBeInTheDocument()

    fireEvent.click(expandPost)
    const links = within(body).getAllByRole("link")
    expect(links.map((anchor) => anchor.getAttribute("href"))).toEqual(urls)
    expect(links.every((anchor) => anchor.getAttribute("rel") === "noreferrer")).toBe(true)
    expect(body).toHaveTextContent("Book 20")
    expect(body).toHaveTextContent(urls[0])
    fireEvent.click(card.getByRole("button", {name: "Show less", expanded: true}))
    expect(within(body).queryByRole("link")).not.toBeInTheDocument()
    expect(card.getAllByRole("link")).toEqual([link])
    expect(watchPost).toHaveBeenCalledOnce()
    unmount()
    expect(stop).toHaveBeenCalledOnce()
  })

  it("wraps an entire address when it crosses the preview limit", () => {
    const url = `https://${host}:8443/blossom/${"f".repeat(64)}.md?download=1#section`
    const content = `You can find it here. ${"Text ".repeat(45)}${url} ${"More ".repeat(100)}`
    showResults([endpoint(url)], {[visitor.eventId]: {content}})
    const button = screen.getByRole("button", {name: "Show full post"})
    const body = document.getElementById(button.getAttribute("aria-controls")!)!
    const heading = screen.getByRole("heading", {level: 2, name: url})
    expect(heading.textContent).toBe(url)
    expect(within(heading).getByRole("link")).toHaveAttribute("href", url)
    expect(body).toHaveTextContent(url)
    expect(body).not.toHaveTextContent("More")
    fireEvent.click(button)
    expect(within(body).getByRole("link", {name: url})).toHaveAttribute("href", url)
  })

  it("attributes ownership separately for each site mentioned by the same note", () => {
    const other = nip19.npubEncode("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5")
    const mine = `https://${host}/mine`
    const theirs = `https://${other}.fips/theirs`
    showResults([endpoint(mine, [owner]), endpoint(theirs, [{...owner, owner: false}])], {
      [owner.eventId]: {content: `My site ${mine} and another site ${theirs}`},
    })
    const articles = screen.getAllByRole("article")
    expect(articles).toHaveLength(2)
    const [first, second] = articles.map((article) => within(article))
    expect(first.getByRole("link")).toHaveAttribute("href", mine)
    expect(first.getByText("Owner-signed post")).toBeVisible()
    expect(second.getByRole("link")).toHaveAttribute("href", theirs)
    expect(second.getByText("Community mention")).toBeVisible()
    expect(second.queryByText("Owner-signed post")).not.toBeInTheDocument()
  })

  it("groups default ports but keeps different schemes, nondefault ports and WebSocket paths separate", () => {
    const urls = [
      `https://${host}/one`, `https://${host}:443/two`, `http://${host}/three`,
      `https://${host}:8443/four`, `wss://${host}/relay`, `wss://${host}/other`, `ws://${host}/relay`,
    ]
    showResults(urls.map((url) => endpoint(url)))
    const cards = screen.getAllByRole("article").map((article) => within(article))
    expect(cards).toHaveLength(6)
    expect(cards.slice(0, 3).map((card) => card.getByRole("link").getAttribute("href"))).toEqual([urls[0], urls[2], urls[3]])
    fireEvent.click(cards[0].getByRole("button", {name: "Show 1 more link"}))
    expect(cards[0].getAllByRole("link")[1]).toHaveAttribute("href", urls[1])
    cards.slice(3).forEach((card, index) => {
      expect(card.getByText("WebSocket")).toBeVisible()
      expect(card.getByRole("heading")).toHaveTextContent(urls[index + 4])
      expect(card.queryByRole("link")).not.toBeInTheDocument()
    })
  })

  it("keeps an explicit listing and first source visible, loading other posts only on demand", () => {
    const fetch = vi.fn()
    const socket = vi.fn()
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("WebSocket", socket)
    const {watchPost, stop} = showResults([{
      ...relay, ownerService, postSources: [owner, visitor],
      badges: ["owner-signed post", "community mention"],
    }], {[owner.eventId]: {content: "My new relay"}, [visitor.eventId]: {content: "Recommended relay"}})
    const card = within(screen.getByRole("article"))
    expect(card.getByRole("heading", {name: "Relay"})).toBeVisible()
    expect(card.getByText("Owner signed")).toBeVisible()
    expect(watchPost).toHaveBeenCalledOnce()
    expect(card.getByText("My new relay")).toBeVisible()
    expect(card.getByText("Owner-signed post")).toBeVisible()
    expect(card.queryByText("Recommended relay")).not.toBeInTheDocument()
    fireEvent.click(card.getByRole("button", {name: "Show 1 more post", expanded: false}))
    expect(card.getByText("Recommended relay")).toBeVisible()
    expect(card.getByText("Community mention")).toBeVisible()
    expect(watchPost).toHaveBeenCalledTimes(2)
    fireEvent.click(card.getByRole("button", {name: "Show fewer posts", expanded: true}))
    expect(card.queryByText("Recommended relay")).not.toBeInTheDocument()
    expect(card.getByText("My new relay")).toBeVisible()
    expect(stop).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
    expect(socket).not.toHaveBeenCalled()
  })

  it("keeps owner service paths separate from a grouped site and independently controls paths, post bodies and sources", () => {
    const urls = ["docs", "status", "more", "api"].map((path) => `https://${host}/${path}`)
    const listed = (url: string, name: string) => ({
      ...endpoint(url, [owner]), title: name, badges: ["owner-signed post"],
      ownerService: {...ownerService, name, protocol: "https", port: "443", path: new URL(url).pathname},
    })
    const {watchPost} = showResults([
      endpoint(urls[2], [visitor, owner]), listed(urls[0], "Documentation"), endpoint(urls[1]), listed(urls[3], "API"),
    ], {[visitor.eventId]: {content: "Public notes"}, [owner.eventId]: {content: "Documentation release"}})
    expect(screen.getByText("3 results")).toBeVisible()
    const [site, explicit, api] = screen.getAllByRole("article").map((row) => within(row))
    expect(site.getByRole("heading").textContent).toBe(urls[2])
    expect(explicit.getByRole("link")).toHaveAttribute("href", urls[0])
    expect(api.getByRole("link")).toHaveAttribute("href", urls[3])
    expect(explicit.getByText("Owner-signed post")).toBeVisible()
    expect(explicit.getByText("Owner signed")).toBeVisible()
    const body = site.getByRole("button", {name: "Show full post"})
    const paths = site.getByRole("button", {name: "Show 1 more link"})
    const posts = site.getByRole("button", {name: "Show 1 more post"})
    fireEvent.click(body)
    fireEvent.click(paths)
    fireEvent.click(posts)
    expect(site.getByRole("link", {name: urls[1]})).toBeVisible()
    expect(site.getByText("Documentation release")).toBeVisible()
    fireEvent.click(paths)
    expect(paths).toHaveAttribute("aria-expanded", "false")
    expect(body).toHaveAttribute("aria-expanded", "true")
    expect(posts).toHaveAttribute("aria-expanded", "true")
    expect(watchPost).toHaveBeenCalledTimes(4)
  })

  it.each([
    ["javascript:alert(1)", false], ["https://127.0.0.1/path", false], ["https://host.fips/path", false],
    ["https://a@cdn.nostr.build/path", false], ["https://cdn.nostr.build/pic", true],
  ] as const)("rejects an unsafe or isolated picture %s and leaves markup as text", (picture, isolated) => {
    const content = `<img src=x> https://unrelated.org/ https://${host}.evil.org/ wss://${host}/`
    showResults([relay], {[visitor.eventId]: {content, picture}}, isolated)
    const card = within(screen.getByRole("article"))
    expect(card.queryByRole("link")).not.toBeInTheDocument()
    fireEvent.click(card.getByRole("button", {name: "Show full post"}))
    expect(card.getByText(content)).toBeVisible()
    expect(screen.getByRole("article").querySelector("img")).toBeNull()
    expect(card.queryByRole("link")).not.toBeInTheDocument()
  })
})

it("shows owner text as supplied without interpreting markup", () => {
  const name = "HTTPS service"
  const description = "<a href='https://example.test'>No markup</a>"
  const url = "https://" + host + ":443/"
  const result = {
    ...endpoint(url), title: name,
    ownerService: {...ownerService, name, description, protocol: "https", port: "443", path: "/"},
  }
  showResults([result], {}, true)
  const row = within(screen.getByRole("article", {name}))
  expect(row.getByText(description)).toBeVisible()
  expect(row.getByText("Owner signed")).toBeVisible()
  expect(row.getAllByRole("link")).toHaveLength(1)
  expect(row.queryByRole("button")).not.toBeInTheDocument()
})
