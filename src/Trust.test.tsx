import {act, fireEvent, render, screen, within} from "@testing-library/react"
import {afterEach, expect, it, vi} from "vitest"

import App from "./App"
import type {DirectoryRuntime, DirectorySearchResult, DirectorySnapshot, PostDetails, TrustSnapshot} from "./lib/types"

const viewer = "a".repeat(64)
const shared: TrustSnapshot = {
  enabled: true, minimum: 10, source: "shared", state: "ready", ranked: 2, total: 3, relay: "wss://scores.example/",
}

const post = {authorPubkey: "b".repeat(64), eventId: "post", createdAt: 1, owner: false, authorRank: 0}
const site: DirectorySearchResult = {
  id: "main", title: "", alias: "", npub: "", host: "sample.fips", kind: "services",
  url: "https://sample.fips/", summary: "", services: "", protocol: "https", overlayEndpoints: "",
  overlayRelays: "", capabilities: "", badges: [], postSources: [post],
}
const archive = {
  ...site, id: "archive", host: "archive.fips", url: "https://archive.fips/",
  postSources: [{...post, authorPubkey: "c".repeat(64), eventId: "older", authorRank: 4}],
}
const docs: DirectorySearchResult = {
  ...site, id: "docs", title: "Docs", host: "docs.fips", url: "https://docs.fips/", postSources: undefined,
  ownerService: {
    name: "Docs", protocol: "https", port: "443", signer: "d".repeat(64), eventId: "owner", createdAt: 1, expiresAt: 60,
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState({}, "", "/")
})

function renderDirectory(trust?: TrustSnapshot, rows = [docs], cached: PostDetails = {}) {
  let directory: DirectorySnapshot = {status: "", syncing: false, hydrated: true, relays: [], trust}
  let notifyDirectory: () => void
  function updateTrust(next: TrustSnapshot) {
    directory = {...directory, trust: next}
    notifyDirectory()
  }
  const setTrust = vi.fn((enabled: boolean, key?: string, minimum = directory.trust?.minimum ?? 10) => {
    updateTrust({...shared, enabled, minimum, state: enabled ? "ready" : "off", source: key ? "personal" : "shared", viewer: key})
  })
  const stop = vi.fn()
  const watchPost = vi.fn<NonNullable<DirectoryRuntime["watchPost"]>>((_source, listener) => {
    listener({content: "Post from relay", picture: "https://example.com/from-relay.jpg"})
    return stop
  })
  const watchCachedPost = vi.fn<NonNullable<DirectoryRuntime["watchCachedPost"]>>((_source, listener) => {
    listener(cached)
    return () => {}
  })
  const service: DirectoryRuntime = {
    getSnapshot: () => directory,
    subscribe: (listener) => { notifyDirectory = listener; return () => {} },
    start: () => () => {},
    setTrust,
    watchPost,
    watchCachedPost,
    updateRelays: vi.fn(),
    search: () => directory.trust?.state === "ready" ? rows : rows.map(row => ({
      ...row,
      postSources: row.postSources?.map(source => ({...source, authorRank: undefined})),
    })),
  }
  render(<App service={service} />)
  return {setTrust, updateTrust, service, watchPost, watchCachedPost, stop}
}

it("keeps Web of Trust and provider controls out of isolated sessions", () => {
  const {setTrust} = renderDirectory()
  expect(screen.queryByRole("checkbox", {name: "Web of Trust"})).toBeNull()
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  expect(screen.queryByRole("button", {name: "Use my Nostr provider"})).toBeNull()
  expect(setTrust).not.toHaveBeenCalled()
})

it("shows source ranks and switches back to ordinary results without a directory revision", () => {
  const {updateTrust} = renderDirectory(shared, [{...docs, postSources: [post]}, archive])
  const toggle = screen.getByRole("checkbox", {name: "Web of Trust"})
  expect(toggle).toBeChecked()
  expect(toggle).toHaveAccessibleDescription("Brainstorm (shared) · Minimum 10 · 2 of 3 contributors ranked")
  expect(screen.getByText("Owner signed")).toBeInTheDocument()
  expect(screen.getByText("Author rank 0/100")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", {name: "How it works"}))
  expect(screen.getByText("wss://scores.example/")).toBeVisible()
  expect(screen.getByText(/Your searches stay in this browser/)).toBeVisible()
  act(() => updateTrust({...shared, state: "unavailable", ranked: 0}))
  expect(toggle).toHaveAccessibleDescription(/Ranks unavailable · All results/)
  expect(screen.getByText("Docs")).toBeInTheDocument()
  expect(screen.getByRole("heading", {name: archive.url})).toBeInTheDocument()
  expect(screen.queryByRole("button", {name: /more result/})).toBeNull()
  expect(screen.queryByText(/rank \d+\/100/)).toBeNull()
})

it("requests only the public key for personal ranks and clears it when switching off", async () => {
  const nostr = {getPublicKey: vi.fn(async () => viewer), signEvent: vi.fn()}
  vi.stubGlobal("nostr", nostr)
  const {setTrust} = renderDirectory(shared)
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  expect(nostr.getPublicKey).not.toHaveBeenCalled()
  const personal = () => fireEvent.click(screen.getByRole("button", {name: "Use my Nostr provider"}))
  personal()
  fireEvent.click(await screen.findByRole("button", {name: "Use shared ranks"}))
  expect(setTrust.mock.calls).toEqual([[true, viewer], [true]])
  personal()
  await screen.findByRole("button", {name: "Use shared ranks"})
  fireEvent.click(screen.getByRole("button", {name: "Close settings"}))
  const toggle = screen.getByRole("checkbox", {name: "Web of Trust"})
  expect(toggle).toHaveAccessibleDescription(/Personal/)
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(setTrust).toHaveBeenLastCalledWith(false)
  fireEvent.click(toggle)
  expect(toggle).toHaveAccessibleDescription(/Brainstorm/)
  expect(nostr.getPublicKey).toHaveBeenCalledTimes(2)
  expect(nostr.signEvent).not.toHaveBeenCalled()
})

it("ignores an extension response after the user disables Web of Trust", async () => {
  let complete!: (key: string) => void
  const key = new Promise<string>(resolve => { complete = resolve })
  vi.stubGlobal("nostr", {getPublicKey: () => key})
  const {setTrust} = renderDirectory(shared)
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  fireEvent.click(screen.getByRole("button", {name: "Use my Nostr provider"}))
  fireEvent.click(screen.getByRole("checkbox", {name: "Use Web of Trust"}))
  await act(async () => complete(viewer))
  expect(setTrust.mock.calls).toEqual([[false]])
})

it("keeps the shared provider if the extension declines", async () => {
  vi.stubGlobal("nostr", {getPublicKey: vi.fn().mockRejectedValue(new Error("Declined"))})
  const {setTrust} = renderDirectory(shared)
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  fireEvent.click(screen.getByRole("button", {name: "Use my Nostr provider"}))
  expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn’t read your public key/)
  expect(setTrust).not.toHaveBeenCalled()
})

it("applies the minimum immediately without saving a relay draft or changing the viewer", () => {
  const {setTrust, service} = renderDirectory({...shared, source: "personal", viewer}, [archive, docs])
  expect(screen.queryByRole("heading", {name: archive.url})).toBeNull()
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  const settings = within(screen.getByRole("region", {name: "Web of Trust"}))
  expect(settings.getByRole("status")).toHaveTextContent("Personal · Minimum 10 · 2 of 3 contributors ranked · 1 unscored")
  expect(settings.getByText(/missing rank keeps/)).toBeVisible()
  const slider = settings.getByRole("slider", {name: "Minimum rank"})
  expect(slider).toHaveAttribute("min", "0")
  expect(slider).toHaveAttribute("max", "100")
  expect(slider).toHaveValue("10")
  fireEvent.change(screen.getByLabelText("Relay list"), {target: {value: "wss://draft.example/"}})
  fireEvent.change(slider, {target: {value: "4"}})
  expect(setTrust).toHaveBeenLastCalledWith(true, viewer, 4)
  expect(settings.getByText("4/100")).toBeVisible()
  fireEvent.click(screen.getByRole("button", {name: "Close settings"}))
  expect(service.updateRelays).not.toHaveBeenCalled()
  expect(screen.getAllByRole("article")).toHaveLength(2)
  expect(screen.getAllByRole("heading").map(row => row.textContent)).toEqual([archive.url, "Docs"])
  fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
  fireEvent.click(screen.getByRole("checkbox", {name: "Use Web of Trust"}))
  fireEvent.change(screen.getByRole("slider"), {target: {value: "100"}})
  expect(setTrust).toHaveBeenLastCalledWith(false, undefined, 100)
  fireEvent.click(screen.getByRole("button", {name: "Close settings"}))
  expect(screen.getByRole("checkbox", {name: "Web of Trust"})).not.toBeChecked()
  expect(screen.getByText("2 results")).toBeVisible()
})

it("counts grouped cards, keeps owner services visible and loads a missing post only after an explicit request", () => {
  const secondPath = {...site, id: "other", url: "https://sample.fips/path"}
  const {watchPost, watchCachedPost, stop} = renderDirectory(shared, [site, docs, secondPath, archive], {
    name: "Writer", picture: "https://example.com/cached.jpg",
  })
  expect(screen.getByText("1 result")).toBeVisible()
  expect(screen.getAllByRole("article")).toHaveLength(1)
  expect(watchCachedPost).not.toHaveBeenCalled()
  const more = screen.getByRole("button", {name: "Show 2 more results"})
  expect(more).toHaveAccessibleDescription(/source ranks below 10/)
  expect(more).toHaveAttribute("aria-expanded", "false")
  fireEvent.click(more)
  expect(more).toHaveAttribute("aria-expanded", "true")
  expect(screen.getByText("3 results")).toBeVisible()
  const cards = screen.getAllByRole("article")
  expect(cards).toHaveLength(3)
  expect(cards[0]).toHaveTextContent("Docs")
  const links = within(cards[1])
  expect(links.getByText("Writer")).toBeVisible()
  expect(links.getByText("Author rank 0/100")).toBeVisible()
  fireEvent.click(links.getByRole("button", {name: "Show 1 more link"}))
  expect(links.getByRole("link", {name: secondPath.url})).toBeVisible()
  expect(cards[2]).toHaveAccessibleName(archive.url)
  expect(screen.queryByRole("button", {name: /announce|sign in|login/i})).toBeNull()
  expect(watchCachedPost).toHaveBeenCalledTimes(2)
  expect(watchPost).not.toHaveBeenCalled()
  expect(cards[1].querySelector("img")).toBeNull()
  fireEvent.click(links.getByRole("button", {name: "Load source post"}))
  expect(watchPost).toHaveBeenCalledOnce()
  expect(links.getByText("Post from relay")).toBeVisible()
  expect(cards[1].querySelector("img")).toBeNull()
  fireEvent.click(screen.getByRole("button", {name: "Show fewer results"}))
  expect(stop).toHaveBeenCalledOnce()
  expect(screen.getByText("1 result")).toBeVisible()
  expect(screen.queryByRole("heading", {name: archive.url})).toBeNull()
})

it("shows every card when all sources rank low and displays cached posts without a network request", () => {
  const {watchPost} = renderDirectory(shared, [site, archive], {content: "Post from cache"})
  expect(screen.getByText("2 results")).toBeVisible()
  expect(screen.getByText(/All matches have source ranks below 10/)).toBeVisible()
  expect(screen.queryByRole("button", {name: /more results|fewer results|Load source post/})).toBeNull()
  expect(screen.getAllByRole("button", {name: "Show full post"})).toHaveLength(2)
  expect(screen.getAllByText("Post from cache")).toHaveLength(2)
  expect(watchPost).not.toHaveBeenCalled()
})

it("collapses more results on query, filter and minimum changes and preserves exact addresses", () => {
  const {updateTrust} = renderDirectory(shared, [archive, {...site, postSources: [{...post, authorRank: 20}]}])
  const reveal = () => fireEvent.click(screen.getByRole("button", {name: "Show 1 more result"}))
  const search = screen.getByRole("searchbox")
  reveal()
  fireEvent.change(search, {target: {value: "arc"}})
  expect(screen.queryByRole("heading", {name: archive.url})).toBeNull()
  reveal()
  fireEvent.click(screen.getByRole("button", {name: "Mentions"}))
  expect(screen.queryByRole("heading", {name: archive.url})).toBeNull()
  reveal()
  act(() => updateTrust({...shared, minimum: 11}))
  expect(screen.queryByRole("heading", {name: archive.url})).toBeNull()
  fireEvent.change(search, {target: {value: "archive.fips"}})
  expect(screen.getByRole("heading", {name: archive.url})).toBeVisible()
  fireEvent.change(search, {target: {value: ""}})
  act(() => updateTrust({...shared, minimum: 0}))
  expect(screen.getByText("2 results")).toBeVisible()
  expect(screen.getByText("Author rank 4/100")).toBeVisible()
})
