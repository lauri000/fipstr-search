import {fireEvent, render, screen, within} from "@testing-library/react"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

import App from "./App"
import type {AuthRuntime, AuthSnapshot, DirectoryRuntime, DirectorySearchResult, DirectorySnapshot, PublishSigner} from "./lib/types"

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
    summary: "Services: http:80 · Transports: udp 172.20.0.10:2121",
    services: "http:80",
    transports: "udp 172.20.0.10:2121",
    npub: "npub1alpharelaysample0000000000000000000000000000000000000000000",
    host: "npub1alpharelaysample0000000000000000000000000000000000000000000.fips",
    url: "http://npub1alpharelaysample0000000000000000000000000000000000000000000.fips/",
    score: 10,
    announcementCount: 3,
    overlayEndpoints: "",
    overlayRelays: "",
    capabilities: "announcement",
    protocol: "",
    canReannounce: true,
    badges: ["announcement"],
    announcedByViewer: true,
  },
]

function makeService(updateRelays = vi.fn(async () => undefined)): DirectoryRuntime {
  return {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    search: (query, _pubkey, kinds) => results.filter((result) =>
      (!kinds?.length || kinds.includes(result.kind)) && result.title.toLowerCase().includes(query),
    ),
    start: () => () => undefined,
    reannounce: vi.fn(async () => undefined),
    updateRelays,
  }
}

function makeAuth(snapshotOverride: Partial<AuthSnapshot> = {}): AuthRuntime {
  const snapshotValue: AuthSnapshot = {
    status: "authenticated",
    extensionAvailable: true,
    pubkey: "a".repeat(64),
    npub: "npub1viewer00000000000000000000000000000000000000000000000000",
    method: "nip07",
    ...snapshotOverride,
  }

  return {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshotValue,
    connectWithExtension: vi.fn(async () => undefined),
    getSigner: () =>
      snapshotValue.status === "authenticated"
        ? ({
            method: snapshotValue.method ?? "nip07",
            pubkey: snapshotValue.pubkey!,
            npub: snapshotValue.npub!,
            signEvent: vi.fn(async () => {
              throw new Error("not used")
            }),
          } satisfies PublishSigner)
        : null,
    logout: vi.fn(),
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
    render(<App auth={makeAuth()} service={makeService(updateRelays)} />)

    fireEvent.click(await screen.findByRole("button", {name: "Open settings"}))
    fireEvent.change(screen.getByLabelText(/relay list/i), {
      target: {value: "wss://relay.one/\nwss://relay.two/"},
    })
    const discovery = screen.getByRole("checkbox", {name: /expand discovery/i})
    expect(discovery).not.toBeChecked()
    expect(screen.getByText(/your IP address/)).toBeInTheDocument()
    fireEvent.click(discovery)
    fireEvent.submit(screen.getByRole("button", {name: "Save relays"}).closest("form")!)

    expect(updateRelays).toHaveBeenCalledWith(["wss://relay.one/", "wss://relay.two/"], true)
  })

  it("shows grouped results with score, viewer state, and an explicit http npub.fips link", async () => {
    render(<App auth={makeAuth()} service={makeService()} />)

    fireEvent.change(await screen.findByRole("searchbox", {name: /search fips discovery announcements/i}), {
      target: {value: "alpha"},
    })

    const link = screen.getByRole("link", {name: /npub1alpharelaysample/i})

    expect(link).toHaveAttribute(
      "href",
      "http://npub1alpharelaysample0000000000000000000000000000000000000000000.fips/",
    )
    expect(screen.getByText("3 announced")).toBeInTheDocument()
    expect(screen.getByText("You announced this")).toBeInTheDocument()
    expect(screen.getByRole("button", {name: "Announce again"})).toBeInTheDocument()
  })

  it("keeps distinct endpoints for one npub and re-announces the selected service by id", async () => {
    const service = makeService()
    const base = results[0]
    const secure = `https://${base.host}:8443/docs/start`
    const socket = `wss://${base.host}:9443/relay`
    service.search = () => [
      {...base, id: "docs", title: "Documentation", url: secure},
      {...base, id: "socket", title: "Relay", url: socket},
    ]
    render(<App auth={makeAuth()} service={service} />)
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "alpha"}})

    const link = screen.getByRole("link", {name: secure})
    expect(link).toHaveAttribute("href", secure)
    expect(link).toHaveAttribute("rel", "noreferrer")
    const relay = within(screen.getByText(socket).closest("article")!)
    expect(relay.queryByRole("link")).not.toBeInTheDocument()
    fireEvent.click(relay.getByRole("button", {name: "Announce again"}))
    expect(service.reannounce).toHaveBeenCalledWith("socket", expect.any(Object))
    expect(await screen.findByText(/Published a re-announcement/)).toBeInTheDocument()
  })

  it("migrates a legacy query to the URL fragment and keeps new searches local", async () => {
    window.history.replaceState({}, "", "/?q=alpha")

    render(<App auth={makeAuth()} service={makeService()} />)

    const input = await screen.findByRole("searchbox", {name: /search fips discovery announcements/i})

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
    render(<App auth={makeAuth()} service={makeService()} />)

    const input = await screen.findByRole("searchbox", {name: /search fips discovery announcements/i})

    window.history.replaceState({}, "", "/#q=alpha")
    fireEvent.popState(window)

    expect(input).toHaveValue("alpha")
  })

  it("prompts logged-out users to connect before announcing", async () => {
    render(
      <App
        auth={makeAuth({
          status: "anonymous",
          pubkey: undefined,
          npub: undefined,
          method: undefined,
        })}
        service={makeService()}
      />,
    )

    fireEvent.change(await screen.findByRole("searchbox", {name: /search fips discovery announcements/i}), {
      target: {value: "alpha"},
    })
    fireEvent.click(screen.getByRole("button", {name: "Connect to announce"}))

    expect(screen.getByText("Connect your browser extension before re-announcing a node.")).toBeInTheDocument()
  })

  it("keeps the result region visible while syncing and when the directory is empty", () => {
    const service = makeService()
    const loading = {...snapshot, hydrated: false, syncing: true, status: "Loading cached directory..."}
    // The previous index may still have rows while its replacement is loading.
    service.getSnapshot = () => loading
    const auth = makeAuth()
    const {rerender} = render(<App auth={auth} service={service} />)
    const list = screen.getByRole("region", {name: "Search results"})
    expect(list).toHaveTextContent(loading.status)
    expect(screen.queryByText("0 results")).not.toBeInTheDocument()

    const empty = {...snapshot, status: ""}
    service.search = () => []
    service.getSnapshot = () => empty
    rerender(<App auth={auth} service={service} />)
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
      transports: "",
      npub: "npub1overlaynode000000000000000000000000000000000000000000000000",
      host: "npub1overlaynode000000000000000000000000000000000000000000000000.fips",
      score: 8,
      announcementCount: 0,
      overlayEndpoints: "UDP 203.0.113.45:2121 · UDP NAT · Tor relayexample.onion:8443",
      overlayRelays: "wss://relay.damus.io stun:stun.l.google.com:19302",
      capabilities: "self-advert udp tor nat stun",
      protocol: "fips-overlay-v1 version 1",
      canReannounce: false,
      badges: ["self-advert", "udp", "tor", "nat", "stun"],
      announcedByViewer: false,
    }
    const service = makeService()
    service.search = (query, _pubkey, kinds) => [...results, overlayResult].filter((result) =>
      (!kinds?.length || kinds.includes(result.kind)) && result.summary.toLowerCase().includes(query),
    )
    render(<App auth={makeAuth()} service={service} />)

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
      .toEqual(["Alpha Relay", overlayResult.title])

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
    expect(screen.getByText("udp")).toBeInTheDocument()
    expect(screen.getByText("nat")).toBeInTheDocument()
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
