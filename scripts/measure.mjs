// Build this file with Vite SSR. Run the generated module in Node 22.
// This process has its own empty database. It cannot send an EVENT or AUTH.
import "fake-indexeddb/auto"
import dns from "node:dns"
import {BlockList} from "node:net"
import {setTimeout as wait} from "node:timers/promises"
import {DEFAULT_RELAYS} from "../src/lib/defaultRelays"
import {EXIT_RELAYS} from "../src/lib/exitAdvert"
import {saveRelaySettings} from "../src/lib/db"

if (import.meta.env.VITE_USE_TEST_RELAY || import.meta.env.VITE_USE_LOCAL_RELAY) {
  throw new Error("The measurement requires the public relay configuration.")
}

const searches = new Set(["wss://search.nos.today/", "wss://relay.ditto.pub/"])
const original = new Set([...DEFAULT_RELAYS, ...EXIT_RELAYS, ...searches])
const attempted = new Set(), queried = new Set(), responsive = new Set(), outboxes = new Set()
const sockets = new Set()
function groups(urls) {
  const groups = {fixed: 0, search: 0, offchain: 0, monitors: 0, outboxes: 0, other: 0}
  for (const url of urls) {
    if (searches.has(url)) groups.search++
    else if (original.has(url)) groups.fixed++
    else if (url === "wss://offchain.pub/") groups.offchain++
    else if (url === "wss://relay.nostr.watch/") groups.monitors++
    else if (outboxes.has(url)) groups.outboxes++
    else groups.other++
  }
  return groups
}

const fromOriginal = new Set(), fromOther = new Set(), fromOutbox = new Set()
let attempts = 0, denied = 0, peak = 0, requests = 0, bytes = 0, stopped = false

// Resolve each host once per connection. Return only public IPv4 addresses to Node.
const excluded = new BlockList()
for (const subnet of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
]) {
  const [address, bits] = subnet.split("/")
  excluded.addSubnet(address, Number(bits))
}
const lookup = dns.lookup
dns.lookup = (host, options, done) => {
  lookup(host, {family: 4, all: true}, (error, records) => {
    if (error) return done(error)
    const addresses = records.filter(({address}) => !excluded.check(address))
    if (!addresses.length) return done(new Error("No public IPv4 address"))
    if (options.all) done(null, addresses)
    else done(null, addresses[0].address, 4)
  })
}

globalThis.WebSocket = class ReadOnlySocket extends WebSocket {
  constructor(url) {
    const target = new URL(url)
    if (stopped || attempts >= 60 || target.protocol !== "wss:" || target.port ||
        target.username || target.password || !/\.[a-z]+$/.test(target.hostname) ||
        target.hostname.endsWith(".fips")) {
      denied++
      throw new Error("Connection outside test limits")
    }
    super(target.href)
    const routes = new Map()
    this.routes = routes
    attempts++
    attempted.add(this.url)
    sockets.add(this)
    peak = Math.max(peak, sockets.size)
    this.addEventListener("close", () => sockets.delete(this))
    this.addEventListener("message", (frame) => {
      if (typeof frame.data !== "string" || (bytes += Buffer.byteLength(frame.data)) > 32 * 1024 * 1024) {
        frame.stopImmediatePropagation()
        this.close()
        return
      }
      try {
        const [type, id, event] = JSON.parse(frame.data)
        if (!routes.has(id)) return
        if (type === "EOSE") responsive.add(this.url)
        if (type === "EVENT" && event?.id) routes.get(id)?.add(event.id)
      } catch {
        // The application handles invalid frames.
      }
    })
  }

  send(data) {
    const [type, id, ...filters] = JSON.parse(data)
    if (type !== "REQ" && type !== "CLOSE") throw new Error("Read-only test")
    if (type === "REQ") {
      const listing = filters.find((filter) => filter.kinds?.some((k) => [37195, 30078, 1].includes(k)))
      if (listing?.authors) outboxes.add(this.url)
      this.routes.set(id, !listing ? null : original.has(this.url) ? fromOriginal : listing.authors ? fromOutbox : fromOther)
      queried.add(this.url)
      requests++
    } else this.routes.delete(id)
    super.send(data)
  }
}

// Import after the socket restriction. Both implementations capture WebSocket.
const {directoryService: service} = await import("../src/lib/directoryService")
await saveRelaySettings(DEFAULT_RELAYS, true)
let firstMs = null
const started = performance.now()
const cpu = process.cpuUsage()
const initialRss = process.memoryUsage.rss()
let peakRss = initialRss
const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()) }, 100)
const unsubscribe = service.subscribe(() => {
  if (firstMs === null && service.search("").length) firstMs = Math.round(performance.now() - started)
})
const stop = service.start()
await wait(45_000)
stopped = true
clearInterval(sample)
const elapsedMs = Math.round(performance.now() - started)
const usage = process.cpuUsage(cpu)
const rows = service.search("")
const progress = service.session?.progress

// Attribute only retained listings. A repeated event on a fixed relay rules out a gain.
function exclusive(source, others) {
  if (!service.index.sources) return null
  return rows.filter(({id}) => {
    const ids = [...service.index.sources.get(id).keys()].map((record) => record.eventId)
    return ids.some((key) => source.has(key)) && !ids.some((key) => others.has(key))
  }).length
}
const additional = exclusive(new Set([...fromOther, ...fromOutbox]), fromOriginal)
const outboxOnly = exclusive(fromOutbox, new Set([...fromOriginal, ...fromOther]))
unsubscribe()
stop()
for (const socket of sockets) socket.close()
const count = (kind) => rows.filter((row) => row.kind === kind).length
console.log(JSON.stringify({
  elapsedMs, firstMs, progress,
  attempts, denied, peak, distinctAttempts: attempted.size, queried: queried.size, responsive: responsive.size,
  queriedGroups: groups(queried), responseGroups: groups(responsive),
  outboxQueried: outboxes.size, requests, bytes,
  initialRss, peakRss, cpuMs: Math.round((usage.user + usage.system) / 1000),
  services: count("services"), websites: rows.filter((row) => /^https?:/.test(row.url)).length,
  postServices: rows.filter((row) => row.postSources?.length).length,
  exits: count("exits"), nodes: count("nodes"), additional, outboxOnly,
}, null, 2))
process.exit(0)
