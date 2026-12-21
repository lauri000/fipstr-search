import {fireEvent, render, screen, within} from "@testing-library/react"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import App from "./App"
import {DEFAULT_RELAYS} from "./lib/defaultRelays"
import type {DirectoryRuntime, DirectorySearchResult, DirectorySnapshot} from "./lib/types"

const snapshot: DirectorySnapshot = {
  status: "Loaded 1 node from cache",
  hydrated: true,
  syncing: false,
  relays: ["wss://temp.iris.to/", "wss://vault.iris.to/"],
}

const results: DirectorySearchResult[] = [
  {
    id: "alpha-http",
    kind: "services",
    title: "Alpha Relay",
    alias: "Alpha Relay",
    summary: "Relay status",
    services: "http:80",
    ownerService: {
      name: "Alpha Relay", description: "Relay status", protocol: "http", port: "80",
      signer: "a".repeat(64), eventId: "1".repeat(64), createdAt: 1_715_000_000, expiresAt: 1_715_086_400,
    },
    npub: "npub1alpharelaysample0000000000000000000000000000000000000000000",
    host: "npub1alpharelaysample0000000000000000000000000000000000000000000.fips",
    url: "http://npub1alpharelaysample0000000000000000000000000000000000000000000.fips/",
    score: 10,
    overlayEndpoints: "",
    overlayRelays: "",
    capabilities: "",
    protocol: "http",
    badges: [],
  },
]

function makeService(updateRelays = vi.fn(async () => undefined)): DirectoryRuntime {
  return {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    search: (query, kinds) => results.filter((result) =>
      (!kinds?.length || kinds.includes(result.kind)) && result.title.toLowerCase().includes(query),
    ),
    start: () => () => undefined,
    updateRelays,
  }
}

describe("App", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/")
  })

  afterEach(() => {
    window.history.replaceState({}, "", "/")
  })

  it("opens settings and saves relay updates through the service", async () => {
    const updateRelays = vi.fn(async () => undefined)
    render(<App service={makeService(updateRelays)} />)

    fireEvent.click(await screen.findByRole("button", {name: "Open settings"}))
    expect(screen.getByRole("textbox", {name: "Relay list"})).toHaveAccessibleDescription(/reads listings/)
    expect(screen.queryByText(/publication|announce/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/relay list/i), {
      target: {value: "wss://relay.one/\nwss://relay.two/"},
    })
    const discovery = screen.getByRole("checkbox", {name: /expand discovery/i})
    expect(discovery).toBeChecked()
    expect(screen.getByText(/your IP address/)).toBeInTheDocument()
    fireEvent.click(discovery)
    fireEvent.submit(screen.getByRole("button", {name: "Save relays"}).closest("form")!)

    expect(updateRelays).toHaveBeenCalledWith(["wss://relay.one/", "wss://relay.two/"], false)
    expect(await screen.findByRole("status")).toHaveTextContent("Saved 2 relays.")
    fireEvent.click(screen.getByRole("button", {name: "Close settings"}))
    expect(screen.getByRole("searchbox")).toBeVisible()
  })

  it("shows the owner and HTTP destination without login or publishing controls", async () => {
    render(<App service={makeService()} />)

    fireEvent.change(await screen.findByRole("searchbox", {name: /search fips listings/i}), {
      target: {value: "alpha"},
    })

    const link = screen.getByRole("link", {name: /npub1alpharelaysample/i})

    expect(link).toHaveAttribute(
      "href",
      "http://npub1alpharelaysample0000000000000000000000000000000000000000000.fips/",
    )
    expect(screen.getByText("Owner signed")).toBeVisible()
    expect(screen.getByText("Relay status")).toBeVisible()
    expect(screen.queryByRole("button", {name: /announce|extension|login|log out/i})).not.toBeInTheDocument()
    expect(within(screen.getByRole("article")).queryByRole("button")).not.toBeInTheDocument()
  })

  it("keeps distinct endpoints for one npub and links only web services", () => {
    const service = makeService()
    const base = results[0]
    const secure = `https://${base.host}:8443/docs/start`
    const socket = `wss://${base.host}:9443/relay`
    service.search = () => [
      {...base, id: "docs", title: "Documentation", url: secure,
        ownerService: {...base.ownerService!, name: "Documentation", protocol: "https", port: "8443", path: "/docs/start"}},
      {...base, id: "socket", title: "Relay", url: socket,
        ownerService: {...base.ownerService!, name: "Relay", protocol: "wss", port: "9443", path: "/relay"}},
      {...base, id: "ssh", title: "Shell", url: undefined,
        ownerService: {...base.ownerService!, name: "Shell", protocol: "ssh", port: "22"}},
    ]
    render(<App service={service} />)
    const list = screen.getByRole("list")
    expect(list.tagName).toBe("OL")
    expect(within(list).getAllByRole("listitem")).toHaveLength(3)
    expect(within(list).getAllByRole("heading").map((heading) => heading.textContent))
      .toEqual(["Documentation", "Relay", "Shell"])
    const link = screen.getByRole("link", {name: secure})
    expect(link).toHaveAttribute("href", secure)
    expect(link).toHaveAttribute("rel", "noreferrer")
    expect(screen.getAllByRole("link")).toHaveLength(1)
    expect(screen.getByRole("article", {name: "Relay"})).toHaveTextContent(socket)
    expect(screen.getByRole("article", {name: "Shell"})).toHaveTextContent(`${base.host}:22 · ssh`)
  })

  it("migrates a legacy query to the URL fragment and keeps new searches local", async () => {
    window.history.replaceState({}, "", "/?q=alpha")

    render(<App service={makeService()} />)

    const input = await screen.findByRole("searchbox", {name: /search fips listings/i})

    expect(input).toHaveValue("alpha")
    expect(screen.getByText("Alpha Relay")).toBeInTheDocument()

    fireEvent.change(input, {
      target: {value: "beta relay"},
    })

    expect(window.location.search).toBe("")
    expect(window.location.hash).toBe("#q=beta+relay")
    expect(new FormData(input.closest("form")!).has("q")).toBe(false)
    fireEvent.change(input, {target: {value: ""}})
    expect(window.location.hash).toBe("")
  })

  it("updates the search query when browser history changes", async () => {
    render(<App service={makeService()} />)

    const input = await screen.findByRole("searchbox", {name: /search fips listings/i})

    window.history.replaceState({}, "", "/#q=alpha")
    fireEvent.popState(window)

    expect(input).toHaveValue("alpha")
  })

  it("shows live feeds only for the current directory and distinguishes syncing from offline", () => {
    const service = makeService()
    const progress = {live: 2, checked: 5, candidates: 7, responsive: 3, active: 1}
    let state = {...snapshot, hydrated: false, syncing: true, progress}
    service.getSnapshot = () => state
    const {rerender} = render(<App service={service} />)
    expect(screen.queryByText("2 live feeds")).toBeNull()

    state = {...state, hydrated: true, progress: {...progress, live: 0}}
    rerender(<App service={service} />)
    expect(screen.getByText("Syncing…")).toBeVisible()
    state = {...state, syncing: false}
    rerender(<App service={service} />)
    expect(screen.getByText("0 live feeds")).toBeVisible()
    state = {...state, progress: {...progress, live: 1}}
    rerender(<App service={service} />)
    expect(screen.getByText("1 live feed")).toBeVisible()
  })

  it("separates live subscriptions from saved discovery counters and keeps the warning with the option", async () => {
    const service = makeService()
    const state = {...snapshot, expanded: true, progress: {live: 7, candidates: 54, checked: 13, responsive: 6, active: 3}}
    service.getSnapshot = () => state
    service.updateRelays = vi.fn().mockRejectedValue(new Error("Invalid relay"))
    render(<App service={service} />)
    fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
    expect(screen.getByText("Relay list")).toBeVisible()
    const option = screen.getByRole("checkbox")
    expect(option).toBeChecked()
    expect(option).toHaveAccessibleDescription(/IP address/)
    expect(screen.getByText("Live subscriptions · 7")).toBeVisible()
    expect(screen.getByText("54 candidates · 13 checked · 6 responded")).toBeVisible()
    fireEvent.click(option)
    expect(option).not.toBeChecked()
    fireEvent.click(screen.getByRole("button", {name: "Reset defaults"}))
    expect(option).toBeChecked()
    expect(screen.getByRole("textbox", {name: "Relay list"})).toHaveValue(DEFAULT_RELAYS.join("\n"))
    fireEvent.click(screen.getByRole("button", {name: "Save relays"}))
    expect(await screen.findByRole("status")).toHaveTextContent("Invalid relay")
  })

  it("shows a read-only relay override and no discovery controls in isolated mode", () => {
    const service = makeService()
    const state = {...snapshot, isolated: true, relays: ["ws://127.0.0.1:7777"], error: "No connection"}
    service.getSnapshot = () => state
    render(<App service={service} />)
    fireEvent.click(screen.getByRole("button", {name: "Open settings"}))
    expect(screen.getByRole("textbox")).toHaveAttribute("readonly")
    expect(screen.getByRole("textbox")).toHaveAccessibleDescription(/reads only from this relay/)
    expect(screen.getByRole("textbox")).toHaveValue(state.relays[0])
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", {name: "Save relays"})).not.toBeInTheDocument()
    expect(screen.getByText("No connection")).toBeVisible()
  })

  it("keeps the result region visible while syncing and when the directory is empty", () => {
    const service = makeService()
    const loading = {...snapshot, hydrated: false, syncing: true, status: "Loading cached directory..."}
    // The previous index may still have rows while its replacement is loading.
    service.getSnapshot = () => loading
    const {rerender} = render(<App service={service} />)
    const list = screen.getByRole("region", {name: "Search results"})
    expect(list).toHaveTextContent(loading.status)
    expect(screen.queryByText("0 results")).not.toBeInTheDocument()

    const empty = {...snapshot, status: ""}
    service.search = () => []
    service.getSnapshot = () => empty
    rerender(<App service={service} />)
    expect(list).toHaveTextContent("No listings yet.")
    expect(screen.getByText("0 results")).toBeInTheDocument()
  })

  it("starts with all results and combines filters without clearing the search", () => {
    const overlayResult: DirectorySearchResult = {
      kind: "nodes",
      id: "npub1overlaynode000000000000000000000000000000000000000000000000",
      title: "npub1overlaynode000000000000000000000000000000000000000000000000",
      alias: "",
      summary: "Overlay endpoints: UDP 203.0.113.45:2121 · UDP NAT · Tor relayexample.onion:8443",
      services: "",
      npub: "npub1overlaynode000000000000000000000000000000000000000000000000",
      host: "npub1overlaynode000000000000000000000000000000000000000000000000.fips",
      score: 8,
      overlayEndpoints: "UDP 203.0.113.45:2121 · UDP NAT · Tor relayexample.onion:8443",
      overlayRelays: "wss://relay.damus.io stun:stun.l.google.com:19302",
      capabilities: "self-advert udp tor nat stun",
      protocol: "fips-overlay-v1 version 1",
      badges: ["self-advert", "udp", "tor", "nat", "stun"],
    }
    const service = makeService()
    service.search = (query, kinds) => [...results, overlayResult].filter((result) =>
      (!kinds?.length || kinds.includes(result.kind)) && result.summary.toLowerCase().includes(query),
    )
    render(<App service={service} />)

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    const filters = within(screen.getByRole("group", {name: "Filter results"}))
    const all = filters.getByRole("button", {name: "All", pressed: true})
    const services = filters.getByRole("button", {name: "Services"})
    const nodes = filters.getByRole("button", {name: "Nodes"})
    const exits = filters.getByRole("button", {name: "Exits"})
    const input = screen.getByRole("searchbox")
    const list = screen.getByRole("region", {name: "Search results"})
    expect(input).toHaveValue("")
    expect(screen.getByText("2 results")).toBeInTheDocument()
    expect(within(list).getAllByRole("heading").map((heading) => heading.textContent))
      .toEqual(["Alpha Relay", overlayResult.host])

    fireEvent.click(services)
    expect(all).toHaveAttribute("aria-pressed", "false")
    expect(list).not.toHaveTextContent(overlayResult.host)
    fireEvent.change(input, {target: {value: "nat"}})
    expect(list).toHaveTextContent("No matching services.")
    fireEvent.click(nodes)
    expect(services).toHaveAttribute("aria-pressed", "true")
    expect(nodes).toHaveAttribute("aria-pressed", "true")
    expect(input).toHaveValue("nat")
    expect(list).toHaveTextContent(overlayResult.host)
    expect(screen.getByText("1 result")).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(list).toHaveTextContent("Self-advert")
    expect(list).toHaveTextContent("UDP 203.0.113.45:2121")
    expect(list).toHaveTextContent("UDP NAT")
    expect(list).toHaveTextContent("STUN")
    expect(list.textContent?.split(overlayResult.npub)).toHaveLength(2)
    expect(list.textContent?.match(/NAT/gi)).toHaveLength(1)
    expect(list.textContent?.match(/TOR/g)).toHaveLength(1)
    expect(within(list).queryByRole("button")).not.toBeInTheDocument()

    fireEvent.change(input, {target: {value: ""}})
    expect(within(list).getAllByRole("article")).toHaveLength(2)
    expect(all).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(services)
    expect(list).not.toHaveTextContent("Alpha Relay")
    fireEvent.click(nodes)
    expect(all).toHaveAttribute("aria-pressed", "true")
    expect(list).toHaveTextContent("Alpha Relay")

    fireEvent.click(services)
    fireEvent.click(exits)
    fireEvent.click(nodes)
    expect(all).toHaveAttribute("aria-pressed", "true")
    expect(filters.getAllByRole("button", {pressed: true})).toHaveLength(1)
  })
})
