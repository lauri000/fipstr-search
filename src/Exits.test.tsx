import {fireEvent, render, screen, within} from "@testing-library/react"
import {nip19} from "nostr-tools"
import {afterEach, describe, expect, it, vi} from "vitest"

import App from "./App"
import type {ExitAdvert} from "./lib/exitAdvert"
import type {DirectoryRuntime, DirectorySearchResult} from "./lib/types"

const npub = nip19.npubEncode("a".repeat(64))
const exit: ExitAdvert = {
  name: "Northern exit",
  about: "x".repeat(200),
  access: "paid",
  country: "FI",
  expiresAt: 1_800_010_800,
  uplinkMbit: 100,
  upPermille: 0,
  priceMsatPerGb: 2000000,
  packages: [
    {id: "week", bytes: 1_000_000_000, sat: 750, days: 7},
    {id: "trial", bytes: 250_000_000, sat: 40, days: 1},
  ],
}
const result: DirectorySearchResult = {
  id: "exit-1", kind: "exits", npub, host: `${npub}.fips`, exit, title: exit.name, alias: exit.name, summary: exit.about,
  services: "exit", transports: "", overlayEndpoints: "", overlayRelays: "", capabilities: "", protocol: "",
  announcementCount: 0, announcedByViewer: false, canReannounce: false,
  badges: ["exit", "FI", "paid", "100 Mbit/s", "2000000 msat/GB"],
}

function renderDirectory() {
  const snapshot = {
    status: "Loaded", hydrated: true, syncing: false, relays: ["wss://directory.example/"],
  }
  const search = vi.fn<DirectoryRuntime["search"]>((query, _pubkey, kinds) =>
    (!kinds?.length || kinds.includes("exits")) && exit.name.includes(query) ? [result] : [],
  )
  const service: DirectoryRuntime = {
    subscribe: () => () => undefined,
    start: () => () => undefined,
    getSnapshot: () => snapshot,
    search,
    reannounce: vi.fn(),
    updateRelays: vi.fn(),
  }
  render(<App service={service} />)
  return service
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState({}, "", "/")
})

describe("Exit discovery", () => {
  it("includes active exits by default and lets users combine or clear filters", () => {
    const service = renderDirectory()
    const all = screen.getByRole("button", {name: "All", pressed: true})
    const exits = screen.getByRole("button", {name: "Exits"})
    const nodes = screen.getByRole("button", {name: "Nodes"})
    const input = screen.getByRole("searchbox")
    expect(screen.getByRole("heading", {name: exit.name})).toBeInTheDocument()
    fireEvent.click(exits)
    expect(service.search).toHaveBeenLastCalledWith("", undefined, ["exits"])
    expect(screen.getByRole("heading", {name: exit.name})).toBeInTheDocument()
    fireEvent.change(input, {target: {value: "  other "}})
    expect(service.search).toHaveBeenLastCalledWith("other", undefined, ["exits"])
    expect(screen.getByText("No matching exits.")).toBeInTheDocument()
    fireEvent.click(nodes)
    expect(service.search).toHaveBeenLastCalledWith("other", undefined, ["exits", "nodes"])
    fireEvent.click(all)
    expect(service.search).toHaveBeenLastCalledWith("other", undefined, [])
    expect(input).toHaveValue("  other ")
    expect(exits).toHaveAttribute("aria-pressed", "false")
    expect(nodes).toHaveAttribute("aria-pressed", "false")
    fireEvent.change(input, {target: {value: ""}})
    expect(screen.getByRole("heading", {name: exit.name})).toBeInTheDocument()
  })

  it("shows terms and expiry, with copying as the only exit action", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", {clipboard: {writeText}})
    const service = renderDirectory()
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "Northern"}})
    const card = within(screen.getByRole("article"))
    expect(card.getByText(exit.about)).toBeInTheDocument()
    expect(card.getByText("100 Mbit/s")).toBeInTheDocument()
    expect(card.getByText("2000000 msat/GB")).toBeInTheDocument()
    expect(card.getByText("0% uptime")).toBeVisible()
    expect(card.getByText("paid")).toBeVisible()
    expect(card.getByText("FI")).toBeVisible()
    const packages = within(card.getByRole("list", {name: "Packages"})).getAllByRole("listitem")
    expect(packages.map((item) => Array.from(item.children, (field) => field.textContent))).toEqual([
      ["week", "1 GB", "750 sat", "7 days"], ["trial", "250 MB", "40 sat", "1 day"],
    ])
    expect(card.getByRole("time")).toHaveAttribute("datetime", new Date(exit.expiresAt * 1000).toISOString())
    expect(card.queryByRole("link")).not.toBeInTheDocument()
    expect(card.getAllByRole("button")).toHaveLength(1)
    expect(writeText).not.toHaveBeenCalled()
    fireEvent.click(card.getByRole("button", {name: "Copy npub"}))
    expect(await card.findByRole("status")).toHaveTextContent("Copied npub.")
    expect(writeText).toHaveBeenCalledWith(npub)
    expect(service.reannounce).not.toHaveBeenCalled()
  })

  it("keeps the full npub visible for manual copying when clipboard access fails", async () => {
    vi.stubGlobal("navigator", {clipboard: {writeText: vi.fn().mockRejectedValue(new Error("denied"))}})
    renderDirectory()
    fireEvent.click(screen.getByRole("button", {name: "Exits"}))
    fireEvent.click(screen.getByRole("button", {name: "Copy npub"}))
    expect(await screen.findByRole("status")).toHaveTextContent("copy it manually")
    expect(screen.getByText(npub)).toBeInTheDocument()
  })
})
