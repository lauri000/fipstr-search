import {nip19} from "nostr-tools"
import {describe, expect, it} from "vitest"

import {extractWebsiteUrls} from "./websiteUrls"

// The public x-coordinate of the secp256k1 generator.
const npub = nip19.npubEncode("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
const host = `${npub}.fips`

describe("extractWebsiteUrls", () => {
  it("preserves explicit ports, escaped paths, query strings and fragments", () => {
    const post = [
      `HTTP://${host.toUpperCase()}:80/path/%2F?q=one&v=2#top`,
      `https://${host}:8443?view=full`,
      `ws://${host}/relay`,
      `WSS://${host}.:443`,
    ].join("\n")

    expect(extractWebsiteUrls(post)).toEqual([
      {npub, protocol: "http", port: "80", path: "/path/%2F?q=one&v=2#top"},
      {npub, protocol: "https", port: "8443", path: "/?view=full"},
      {npub, protocol: "ws", port: "", path: "/relay"},
      {npub, protocol: "wss", port: "443", path: "/"},
    ])
  })

  it("handles Markdown, prose punctuation and balanced path delimiters", () => {
    const post = `[Read](https://${host}/guide(v2)), <http://${host}> and 'wss://${host}/feed'.`
    expect(extractWebsiteUrls(post).map(({path}) => path)).toEqual(["/guide(v2)", "/", "/feed"])
  })

  it("requires a canonical npub checksum and a valid x-only public key", () => {
    const badChecksum = npub.slice(0, -1) + (npub.endsWith("q") ? "p" : "q")
    const offCurve = nip19.npubEncode("ff".repeat(32))
    expect(extractWebsiteUrls(`https://${badChecksum}.fips http://${offCurve}.fips`)).toEqual([])
  })

  it("rejects bare hosts, aliases, credentials, malformed ports and lookalikes", () => {
    const post = [
      host, `//${host}`, `ftp://${host}`, `xhttps://${host}`, "https://local.fips",
      `https://sub.${host}`, `https://${host}.example.org`, `https://${host}@example.org`,
      `https://example.org@${host}`, `https://${host}\\@example.org`, `http://${host}:`,
      `http://${host}:0`, `ws://${host}:65536`, `wss://${host}:abc/path`,
    ].join(" ")
    expect(extractWebsiteUrls(post)).toEqual([])
  })
})
