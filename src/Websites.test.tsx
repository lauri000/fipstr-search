import {fireEvent, render, screen, within} from "@testing-library/react"
import {nip19} from "nostr-tools"
import {afterEach, describe, expect, it, vi} from "vitest"

import App from "./App"
import type {DirectoryRuntime, DirectorySearchResult} from "./lib/types"

const owner = {eventId: "1".repeat(64), authorPubkey: "a".repeat(64), createdAt: 1_715_000_000, owner: true}
const visitor = {eventId: "2".repeat(64), authorPubkey: "b".repeat(64), createdAt: 1_716_000_000, owner: false}
const npub = nip19.npubEncode(owner.authorPubkey)
const host = `${npub}.fips`

function showResult(overrides: Partial<DirectorySearchResult> = {}) {
  const result: DirectorySearchResult = {
    id: "relay", kind: "services", title: "Relay", alias: "", summary: "", services: "wss", transports: "",
    npub, host, url: `wss://${host}:9443/feed`, protocol: "wss", announcementCount: 0,
    overlayEndpoints: "", overlayRelays: "", capabilities: "", canReannounce: false,
    announcedByViewer: false, badges: ["community mention"], postSources: [visitor],
    ...overrides,
  }
  const snapshot = {status: "", hydrated: true, syncing: false, nodesCount: 0, relayCount: 0, relays: []}
  const service: DirectoryRuntime = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    start: () => () => undefined,
    search: () => [result],
    reannounce: vi.fn(),
    updateRelays: vi.fn(),
  }
  render(<App service={service} />)
  fireEvent.change(screen.getByRole("searchbox"), {target: {value: "relay"}})
  return within(screen.getByRole("article"))
}

describe("website sources", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/")
    vi.unstubAllGlobals()
  })

  it("shows a community mention without claiming ownership or offering to announce it", () => {
    const card = showResult()
    expect(card.getByText("1 post")).toBeInTheDocument()
    expect(card.getByText("community mention")).toBeInTheDocument()
    expect(card.queryByText("self-advert")).not.toBeInTheDocument()
    expect(card.queryByRole("button")).not.toBeInTheDocument()
    expect(card.queryByRole("link")).not.toBeInTheDocument()
  })

  it("expands owner and community sources with their authors, times and event IDs without connecting", async () => {
    const fetch = vi.fn()
    const socket = vi.fn()
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("WebSocket", socket)
    const card = showResult({postSources: [owner, visitor], badges: ["owner-signed post", "community mention"]})
    expect(card.getByText("2 posts")).toBeInTheDocument()
    expect(card.queryByText(owner.eventId)).not.toBeInTheDocument()
    fireEvent.click(card.getByText("Source posts (2)"))

    const rows = await card.findAllByRole("listitem")
    expect(rows).toHaveLength(2)
    for (const [index, post] of [owner, visitor].entries()) {
      const row = within(rows[index])
      expect(row.getByText(post.owner ? "Owner-signed post" : "Community mention")).toBeVisible()
      expect(row.getByText(nip19.npubEncode(post.authorPubkey))).toBeVisible()
      expect(row.getByText(post.eventId)).toBeVisible()
      expect(rows[index].querySelector("time")).toHaveAttribute("datetime", new Date(post.createdAt * 1000).toISOString())
    }
    expect(card.queryByRole("link")).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    expect(socket).not.toHaveBeenCalled()
  })

  it("keeps the original human announcement count and action alongside post sources", () => {
    const card = showResult({canReannounce: true, announcementCount: 3, badges: ["announcement", "community mention"]})
    expect(card.getByText("3 announced")).toBeInTheDocument()
    expect(card.getByText("Source posts (1)")).toBeInTheDocument()
    expect(card.getByRole("button", {name: "Connect to announce"})).toBeInTheDocument()
  })
})
