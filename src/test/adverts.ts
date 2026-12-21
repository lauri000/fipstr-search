import {finalizeEvent} from "nostr-tools"

export function signedOverlay(key: Uint8Array, created_at: number, addr: string, expiresAt?: number) {
  const identifier = "fips-overlay-v1"
  const tags = [["d", identifier], ["protocol", identifier], ["version", "1"]]
  if (expiresAt !== undefined) tags.push(["expiration", String(expiresAt)])
  const content = JSON.stringify({identifier, version: 1, endpoints: [{transport: "udp", addr}]})
  return finalizeEvent({kind: 37195, created_at, tags, content}, key)
}

export function signedServices(
  key: Uint8Array, created_at: number,
  services: {name: string; protocol: string; port: number; path?: string; description?: string}[],
  expiresAt = created_at + 86_400,
) {
  const identifier = "fips-services-v1"
  const tags = [["d", identifier], ["protocol", identifier], ["version", "1"], ["expiration", String(expiresAt)]]
  const content = JSON.stringify({identifier, version: 1, services})
  return finalizeEvent({kind: 37195, created_at, tags, content}, key)
}
