import {npubEncode} from "nostr-tools/nip19"
import {verifyEvent} from "nostr-tools/pure"

import type {AuthRuntime, AuthSnapshot, PublishSigner} from "./types"

const EXTENSION_WAIT_MS = 4_000
const EXTENSION_POLL_MS = 250
const EXTENSION_MONITOR_MS = 20_000

const DEFAULT_MISSING_EXTENSION_ERROR = "No NIP-07 signer was detected in this browser."

type NostrExtension = NonNullable<Window["nostr"]>
type NostrAwareGlobal = typeof globalThis & {
  nostr?: Window["nostr"]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function hasSignerMethods(value: unknown): value is NostrExtension {
  if (!isRecord(value)) {
    return false
  }

  try {
    return typeof Reflect.get(value, "getPublicKey") === "function" && typeof Reflect.get(value, "signEvent") === "function"
  } catch {
    return false
  }
}

function firefoxMissingExtensionError() {
  if (typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent)) {
    return `${DEFAULT_MISSING_EXTENSION_ERROR} If you're using Firefox, install nos2x-fox or reload after granting this site extension access.`
  }

  return DEFAULT_MISSING_EXTENSION_ERROR
}

function getNostrExtension() {
  if (typeof window === "undefined") {
    return undefined
  }

  const candidates = [window.nostr, window.wrappedJSObject?.nostr, (globalThis as NostrAwareGlobal).nostr]

  for (const candidate of candidates) {
    if (hasSignerMethods(candidate)) {
      return candidate
    }
  }

  return undefined
}

function snapshotWithAvailability(snapshot: Omit<AuthSnapshot, "extensionAvailable">): AuthSnapshot {
  return {
    ...snapshot,
    extensionAvailable: Boolean(getNostrExtension()),
  }
}

// Some extensions inject their API after the page loads.
function waitForExtension(signal: AbortSignal) {
  const existing = getNostrExtension()
  if (existing || signal.aborted || typeof window === "undefined") return existing

  return new Promise<NostrExtension | undefined>((resolve) => {
    const deadline = Date.now() + EXTENSION_WAIT_MS
    const check = () => {
      const extension = getNostrExtension()
      if (!signal.aborted && !extension && Date.now() < deadline) return
      clearInterval(interval)
      signal.removeEventListener("abort", check)
      resolve(extension)
    }
    const interval = window.setInterval(check, EXTENSION_POLL_MS)
    signal.addEventListener("abort", check)
  })
}

export class AuthService implements AuthRuntime {
  private readonly listeners = new Set<() => void>()
  private stopMonitoring?: () => void
  private session?: AbortController
  private signer: PublishSigner | null = null
  private state = snapshotWithAvailability({status: "anonymous"})

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    if (!this.stopMonitoring && typeof window !== "undefined") this.stopMonitoring = this.monitor()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size) return
      this.stopMonitoring?.()
      this.stopMonitoring = undefined
      if (this.state.status === "authenticating") this.logout()
    }
  }

  getSnapshot = () => this.state

  getSigner = () => this.signer

  logout = () => {
    this.session?.abort()
    this.session = undefined
    this.signer = null
    this.setState({status: "anonymous"})
  }

  async connectWithExtension() {
    this.session?.abort()
    this.session = new AbortController()
    const {signal} = this.session
    this.signer = null
    this.setState({status: "authenticating"})

    try {
      const extension = await waitForExtension(signal)
      if (signal.aborted) return
      if (!extension) throw new Error(firefoxMissingExtensionError())

      const pubkey = await extension.getPublicKey()
      if (signal.aborted) return
      const npub = npubEncode(pubkey)
      this.signer = {
        method: "nip07", pubkey, npub,
        signEvent: async (event) => {
          // A browser prompt can stay open after the user logs out.
          signal.throwIfAborted()
          const signed = await extension.signEvent({...event, pubkey})
          signal.throwIfAborted()
          if (signed.pubkey !== pubkey) throw new Error("The signer returned a different public key.")
          if (!verifyEvent(signed)) throw new Error("The signer returned an invalid signature.")
          return signed
        },
      }
      this.setState({status: "authenticated", pubkey, npub, method: this.signer.method})
    } catch (error) {
      if (signal.aborted) return
      this.session = undefined
      this.setState({status: "anonymous", error: error instanceof Error ? error.message : "Unknown signer error"})
    }
  }

  private setState(next: Omit<AuthSnapshot, "extensionAvailable">) {
    this.state = snapshotWithAvailability(next)
    for (const listener of this.listeners) listener()
  }

  private monitor() {
    const controller = new AbortController()
    const {signal} = controller
    let timeout: number | undefined
    const check = (deadline: number) => {
      const available = Boolean(getNostrExtension())
      const clearError = available && this.state.error?.startsWith(DEFAULT_MISSING_EXTENSION_ERROR)
      if (available !== this.state.extensionAvailable || clearError) {
        this.setState({...this.state, error: clearError ? undefined : this.state.error})
      }
      if (!available && !signal.aborted && Date.now() < deadline) {
        timeout = window.setTimeout(() => check(deadline), EXTENSION_POLL_MS)
      }
    }
    const refresh = () => {
      clearTimeout(timeout)
      check(Date.now() + EXTENSION_MONITOR_MS)
    }
    window.addEventListener("focus", refresh, {signal})
    window.addEventListener("pageshow", refresh, {signal})
    window.addEventListener("load", refresh, {signal, once: true})
    document.addEventListener("visibilitychange", refresh, {signal})
    refresh()
    return () => {
      controller.abort()
      clearTimeout(timeout)
    }
  }
}

export const authService = new AuthService()
