import {finalizeEvent, type Event, verifiedSymbol} from "nostr-tools/pure"
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"

// Exercise the real Applesauce pool, routing, verification and teardown. Only the wire is fake.
const sockets: FakeSocket[] = []
class FakeSocket extends EventTarget {
  readyState = 0
  sent: [string, string, ...unknown[]][] = []
  constructor(readonly url: string) {
    super()
    sockets.push(this)
  }

  set onopen(listener: EventListener) { this.addEventListener("open", listener) }
  set onclose(listener: EventListener) { this.addEventListener("close", listener) }
  set onmessage(listener: EventListener) { this.addEventListener("message", listener) }

  open() {
    this.readyState = 1
    this.dispatchEvent(new globalThis.Event("open"))
  }

  send(text: string) { this.sent.push(JSON.parse(text)) }
  receive(...message: unknown[]) {
    this.dispatchEvent(new MessageEvent("message", {data: JSON.stringify(message)}))
  }

  close() { this.readyState = 3 }
  disconnect(wasClean = true) {
    this.close()
    this.dispatchEvent(new CloseEvent("close", {wasClean}))
  }
}

vi.stubGlobal("WebSocket", FakeSocket)
const {ApplesauceClient} = await import("./relayClient")
vi.unstubAllGlobals()

const url = "wss://read.example"
const filters = [{kinds: [1], "#t": ["fips"]}]
const event = finalizeEvent(
  {kind: 1, tags: [["t", "fips"]], created_at: 20, content: "FIPS"},
  new Uint8Array(32).fill(1),
)

describe("ApplesauceClient", () => {
  let client: InstanceType<typeof ApplesauceClient>

  beforeEach(() => {
    sockets.length = 0
    vi.useFakeTimers()
    client = new ApplesauceClient()
  })

  afterEach(() => {
    client.close()
    vi.useRealTimers()
  })

  it("uses one REQ across EOSE and only emits matching, verified events", () => {
    const received: (Event | "EOSE")[] = []
    const live = client.read(url, filters, true)
    expect(sockets).toHaveLength(0)
    const subscription = live.subscribe((value) => received.push(value))
    const [socket] = sockets
    socket.open()
    const [[, id]] = socket.sent
    expect(socket.sent).toEqual([["REQ", id, ...filters]])
    socket.receive("EVENT", id, {...event, tags: [[null]]})
    socket.receive("EVENT", id, {...event, content: "forged"})
    socket.receive("EVENT", id, {...event, sig: "0".repeat(128)})
    socket.receive("EVENT", id, finalizeEvent({...event, tags: []}, new Uint8Array(32).fill(1)))
    socket.receive("EVENT", id, event)
    socket.receive("EOSE", id)
    vi.advanceTimersByTime(60_000)
    socket.receive("EVENT", id, event)
    expect(received).toEqual([event, "EOSE", event])
    expect((received[0] as Event)[verifiedSymbol]).toBe(true)
    expect(socket.sent).toHaveLength(1)
    subscription.unsubscribe()
    expect(socket.sent.at(-1)).toEqual(["CLOSE", id])
    expect(socket.readyState).toBe(3)
    expect(client.backoff(url)).toBe(0)
  })

  it("ends only the temporary REQ at EOSE and shares a socket until the last cancellation", () => {
    const received = vi.fn()
    const temporary = client.read(url, [{kinds: [1], search: ".fips"}], false).subscribe(received)
    const live = client.read(url + "/", filters, true).subscribe()
    expect(sockets).toHaveLength(1)
    const [socket] = sockets
    socket.open()
    const [[, id]] = socket.sent
    socket.receive("EVENT", id, event)
    socket.receive("EOSE", id)
    expect(received.mock.calls).toEqual([["EOSE"]])
    expect(temporary.closed).toBe(true)
    expect(socket.sent.at(-1)).toEqual(["CLOSE", id])
    expect(socket.readyState).toBe(1)
    expect(live.closed).toBe(false)
    live.unsubscribe()
    expect(socket.readyState).toBe(3)
    client.read(url, filters, false).subscribe()
    expect(sockets).toHaveLength(2)
    client.close()
    expect(sockets[1].readyState).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("uses an absolute EOSE deadline, records backoff and lets the scheduler retry", () => {
    const error = vi.fn()
    client.read(url, filters, false).subscribe({error})
    const [socket] = sockets
    socket.open()
    vi.advanceTimersByTime(7_999)
    socket.receive("EVENT", socket.sent[0][1], event)
    expect(error).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(error).toHaveBeenCalledWith(expect.objectContaining({message: "Relay EOSE timeout"}))
    expect(socket.readyState).toBe(3)
    expect(client.backoff(url)).toBe(30_000)
    vi.advanceTimersByTime(30_000)
    expect(client.backoff(url)).toBe(0)
    expect(sockets).toHaveLength(1)
    client.read(url, filters, false).subscribe({error})
    sockets[1].open()
    sockets[1].receive("EOSE", sockets[1].sent[0][1])
    expect(error).toHaveBeenCalledOnce()
    expect(client.backoff(url)).toBe(0)
  })

  it.each(["AUTH", "CLOSED", "clean close", "connection error"])("fails on %s without retries or authentication", (reason) => {
    const error = vi.fn()
    client.read(url, filters, true).subscribe({error})
    const [socket] = sockets
    socket.open()
    const [[, id]] = socket.sent
    if (reason === "AUTH") {
      socket.receive("AUTH", "challenge")
      socket.receive("CLOSED", id, "auth-required: sign in")
    } else if (reason === "CLOSED") socket.receive("CLOSED", id, "finished")
    else socket.disconnect(reason === "clean close")
    expect(error).toHaveBeenCalledOnce()
    expect(client.backoff(url)).toBeGreaterThan(0)
    vi.advanceTimersByTime(60_000)
    expect(sockets).toHaveLength(1)
    expect(socket.sent.map(([type]) => type)).toEqual(["REQ"])
    client.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("limits history even when the relay sends only unrelated events", () => {
    const error = vi.fn()
    const next = vi.fn()
    client.read(url, [{kinds: [37195], limit: 1}], false).subscribe({error, next})
    const [socket] = sockets
    socket.open()
    const [[, id]] = socket.sent
    for (let i = 0; i < 34; i++) socket.receive("EVENT", id, event)
    expect(error).toHaveBeenCalledWith(expect.objectContaining({message: "Relay history limit exceeded"}))
    expect(next).not.toHaveBeenCalled()
    expect(socket.readyState).toBe(3)
  })

  it("stops a stream of malformed events and rejects oversized frames before delivery", () => {
    const error = vi.fn()
    const next = vi.fn()
    client.read(url, filters, true).subscribe({error, next})
    const [socket] = sockets
    socket.open()
    const [[, id]] = socket.sent
    socket.receive("EOSE", id)
    for (let i = 0; i < 33; i++) socket.receive("EVENT", id, {})
    expect(error).toHaveBeenCalledOnce()
    expect(socket.readyState).toBe(3)
    client.read("wss://other.example", filters, false).subscribe({error, next})
    sockets[1].open()
    sockets[1].receive("NOTICE", "x".repeat(131_073))
    expect(sockets[1].readyState).toBe(3)
    sockets[1].disconnect()
    expect(error).toHaveBeenCalledTimes(2)
    expect(next.mock.calls).toEqual([["EOSE"]])
  })

  it("publishes only to the given URLs and requires an explicit positive OK", async () => {
    client.read(url, filters, true).subscribe()
    sockets[0].open()
    const pending = client.publish(["wss://a.example", "wss://a.example/", "wss://b.example"], event)
    expect(sockets.map((s) => s.url)).toEqual([url + "/", "wss://a.example/", "wss://b.example/"])
    for (const socket of sockets.slice(1)) {
      socket.open()
      expect(socket.sent).toEqual([["EVENT", JSON.parse(JSON.stringify(event))]])
    }
    sockets[1].receive("OK", event.id, false, "auth-required: sign in")
    sockets[2].receive("OK", event.id, true, "")
    await expect(pending).resolves.toBeUndefined()
    expect(sockets.map((s) => s.readyState)).toEqual([1, 3, 3])
    expect(sockets[0].sent.map(([type]) => type)).toEqual(["REQ"])

    const denied = client.publish([url], event)
    sockets[0].receive("OK", event.id, "false", "")
    await expect(denied).rejects.toThrow("No configured relay")
    expect(sockets[0].readyState).toBe(1)
    await expect(client.publish([], event)).rejects.toThrow("No configured relay")
  })

  it("cancels writes on timeout or stop and releases all timers and sockets", async () => {
    const timedOut = client.publish([url], event)
    vi.advanceTimersByTime(4_500)
    await expect(timedOut).rejects.toThrow("No configured relay")
    const cancelled = client.publish([url], event)
    const read = client.read(url, filters, true).subscribe()
    client.close()
    await expect(cancelled).rejects.toThrow("No configured relay")
    expect(read.closed).toBe(true)
    expect(sockets.map((s) => s.readyState)).toEqual([3, 3])
    expect(vi.getTimerCount()).toBe(0)
  })
})
