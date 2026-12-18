import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {finalizeEvent, generateSecretKey, getPublicKey, nip19} from "nostr-tools"

import {AuthService} from "./authService"

type NostrAwareGlobal = typeof globalThis & {
  nostr?: Window["nostr"]
}

describe("AuthService", () => {
  beforeEach(() => {
    delete window.nostr
    delete window.wrappedJSObject
    delete (globalThis as NostrAwareGlobal).nostr
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("reports a missing extension without authenticating", async () => {
    const auth = new AuthService()

    vi.useFakeTimers()
    const login = auth.connectWithExtension()
    await vi.advanceTimersByTimeAsync(4_000)
    await login

    expect(auth.getSnapshot().status).toBe("anonymous")
    expect(auth.getSnapshot().error).toBe("No NIP-07 signer was detected in this browser.")
    expect(auth.getSigner()).toBeNull()
  })

  it("shows a Firefox-specific hint when no extension is detected", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      userAgent: "Mozilla/5.0 Firefox/138.0",
    })

    const auth = new AuthService()

    vi.useFakeTimers()
    const login = auth.connectWithExtension()
    await vi.advanceTimersByTimeAsync(4_000)
    await login

    expect(auth.getSnapshot().error).toContain("nos2x-fox")
    vi.unstubAllGlobals()
  })

  it("uses a NIP-07 extension signer when available and forgets it on logout", async () => {
    const auth = new AuthService()
    const secretKey = generateSecretKey()
    const pubkey = getPublicKey(secretKey)

    window.nostr = {
      getPublicKey: vi.fn(async () => pubkey),
      signEvent: vi.fn(async (event) => finalizeEvent(event, secretKey)),
    }

    await auth.connectWithExtension()

    const snapshot = auth.getSnapshot()
    const signer = auth.getSigner()
    const signed = await signer?.signEvent({
      kind: 37195,
      created_at: 123,
      tags: [["npub", nip19.npubEncode(pubkey)]],
      content: "",
    })

    expect(snapshot.status).toBe("authenticated")
    expect(snapshot.method).toBe("nip07")
    expect(window.nostr.getPublicKey).toHaveBeenCalled()
    expect(window.nostr.signEvent).toHaveBeenCalled()
    expect(signed?.pubkey).toBe(pubkey)

    auth.logout()

    expect(auth.getSnapshot().status).toBe("anonymous")
    expect(auth.getSigner()).toBeNull()
  })

  it("recognizes an extension that appears after startup", async () => {
    vi.useFakeTimers()

    const auth = new AuthService()
    const secretKey = generateSecretKey()
    const pubkey = getPublicKey(secretKey)

    const unsubscribe = auth.subscribe(() => undefined)

    expect(auth.getSnapshot().extensionAvailable).toBe(false)

    window.setTimeout(() => {
      window.nostr = {
        getPublicKey: vi.fn(async () => pubkey),
        signEvent: vi.fn(async (event) => finalizeEvent(event, secretKey)),
      }
    }, 300)

    await vi.advanceTimersByTimeAsync(600)

    expect(auth.getSnapshot().extensionAvailable).toBe(true)
    unsubscribe()
  })

  it("recognizes a signer injected on wrappedJSObject", async () => {
    const auth = new AuthService()
    const secretKey = generateSecretKey()
    const pubkey = getPublicKey(secretKey)

    window.wrappedJSObject = {
      nostr: {
        getPublicKey: vi.fn(async () => pubkey),
        signEvent: vi.fn(async (event) => finalizeEvent(event, secretKey)),
      },
    }

    await auth.connectWithExtension()

    expect(auth.getSnapshot().status).toBe("authenticated")
    expect(auth.getSnapshot().pubkey).toBe(pubkey)
  })

  it("waits briefly for a late-injected extension before failing", async () => {
    vi.useFakeTimers()

    const auth = new AuthService()
    const secretKey = generateSecretKey()
    const pubkey = getPublicKey(secretKey)

    window.setTimeout(() => {
      window.nostr = {
        getPublicKey: vi.fn(async () => pubkey),
        signEvent: vi.fn(async (event) => finalizeEvent(event, secretKey)),
      }
    }, 300)

    const connectPromise = auth.connectWithExtension()
    await vi.advanceTimersByTimeAsync(600)
    await connectPromise

    expect(auth.getSnapshot().status).toBe("authenticated")
    expect(auth.getSnapshot().pubkey).toBe(pubkey)
  })

  it("releases the extension listeners and timers when the last subscriber leaves", async () => {
    vi.useFakeTimers()
    const auth = new AuthService()
    const first = auth.subscribe(vi.fn())
    const last = auth.subscribe(vi.fn())
    first()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(vi.getTimerCount()).toBe(0)
    window.dispatchEvent(new Event("focus"))
    expect(vi.getTimerCount()).toBe(1)

    const login = auth.connectWithExtension()
    last()
    expect(vi.getTimerCount()).toBe(0)
    await login
    window.dispatchEvent(new Event("focus"))
    document.dispatchEvent(new Event("visibilitychange"))
    expect(vi.getTimerCount()).toBe(0)
    expect(auth.getSnapshot().status).toBe("anonymous")

    const stop = auth.subscribe(vi.fn())
    expect(vi.getTimerCount()).toBe(1)
    stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("discards a public key that arrives after logout", async () => {
    const auth = new AuthService()
    const getPublicKey = vi.fn(async () => "a".repeat(64))
    window.nostr = {getPublicKey, signEvent: vi.fn()}
    const pending = auth.connectWithExtension()
    await Promise.resolve()
    expect(getPublicKey).toHaveBeenCalledOnce()
    auth.logout()
    await pending
    expect(auth.getSnapshot().status).toBe("anonymous")
    expect(auth.getSigner()).toBeNull()
  })

  it("rejects a pending signature and a retained signer after logout", async () => {
    const auth = new AuthService()
    const key = generateSecretKey()
    window.nostr = {
      getPublicKey: async () => getPublicKey(key),
      signEvent: vi.fn(async (event) => finalizeEvent(event, key)),
    }
    await auth.connectWithExtension()
    const signer = auth.getSigner()!
    const template = {kind: 37195, created_at: 20, content: "", tags: []}
    const pending = signer.signEvent(template)
    auth.logout()
    await expect(pending).rejects.toMatchObject({name: "AbortError"})
    await expect(signer.signEvent(template)).rejects.toMatchObject({name: "AbortError"})
    expect(window.nostr.signEvent).toHaveBeenCalledOnce()
  })
})
