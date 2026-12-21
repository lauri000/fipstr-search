import {useId, useRef, useState} from "react"

import {Icon} from "./Icon"
import type {DirectoryRuntime, TrustSnapshot} from "./lib/types"

type TrustProps = {
  trust: TrustSnapshot
  onChange: NonNullable<DirectoryRuntime["setTrust"]>
}

function trustStatus(trust: TrustSnapshot) {
  const source = trust.source === "personal" ? "Personal" : "Brainstorm (shared)"
  if (!trust.enabled) return "Off · All results"
  if (trust.state === "loading") return "Loading ranks…"
  if (trust.state === "unavailable") return `${source} · Ranks unavailable · All results`
  const authors = trust.total === 1 ? "contributor" : "contributors"
  return `${source} · Minimum ${trust.minimum} · ${trust.ranked} of ${trust.total} ${authors} ranked`
}

function TrustExplanation({trust}: {trust: TrustSnapshot}) {
  return (
    <>
      <p>A mention moves under “Show more” only when every post author ranks below the minimum.
        A missing rank keeps the mention visible. A rank of 0 counts as a score.</p>
      <p>Owner-signed posts, exact npub, host or URL matches, nodes and exits stay visible.
        Owner adverts also stay visible in All.
        Ranks describe people. A mention can be criticism and doesn’t verify the service.</p>
      <p>With Web of Trust on, the score relay{trust.relay && <> (<bdi>{trust.relay}</bdi>)</>} sees your IP address
        and contributors’ public keys. Your searches stay in this browser.</p>
    </>
  )
}

export function TrustControls({trust, onChange}: TrustProps) {
  const [expanded, setExpanded] = useState(false)
  const statusId = useId()
  const helpId = useId()
  return (
    <>
      <label className="trust-toggle">
        <input type="checkbox" checked={trust.enabled} aria-describedby={statusId}
          onChange={(event) => onChange(event.target.checked)} />
        Web of Trust
      </label>
      <span className="trust-status" role="status" id={statusId}>{trustStatus(trust)}</span>
      <button type="button" className="trust-help-toggle" title="How it works" aria-label="How it works"
        aria-expanded={expanded} aria-controls={helpId} onClick={() => setExpanded(!expanded)}>
        <Icon name="Info" />
      </button>
      <div className="trust-help" id={helpId} hidden={!expanded}>
        <p>Change the minimum rank in Settings. Set it to 0 to see all results.</p>
        <TrustExplanation trust={trust} />
      </div>
    </>
  )
}

function PersonalProvider({trust, onChange}: TrustProps) {
  const button = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function selectProvider() {
    if (trust.viewer) return onChange(true)
    setPending(true)
    setError("")
    try {
      const {nostr} = window as Window & {nostr?: {getPublicKey(): Promise<string>}}
      const key = await nostr?.getPublicKey()
      if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) {
        setError("A Nostr extension with a public key is required.")
        return
      }
      // Discard a late response if Settings closed or Web of Trust was switched off.
      if (button.current) onChange(true, key)
    } catch {
      setError("Couldn’t read your public key. Check your Nostr extension and try again.")
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <button ref={button} type="button" className="row-button" disabled={pending}
        aria-describedby="provider-help" onClick={selectProvider}>
        {trust.viewer ? "Use shared ranks" : pending ? "Waiting for extension…" : "Use my Nostr provider"}
      </button>
      <p id="provider-help">For personal ranks, Search reads your public key from your extension and sends it
        to lookup relays to find your public provider. If none is listed, Search uses Brainstorm.
        Turning Web of Trust off or reloading the page clears your selection.</p>
      {error && <p role="alert">{error}</p>}
    </>
  )
}

export function TrustSettings({trust, onChange}: TrustProps) {
  return (
    <section className="settings-section trust-settings" aria-labelledby="trust-heading">
      <h2 id="trust-heading">Web of Trust</h2>
      <div className="discovery-option">
        <input type="checkbox" id="trust-toggle" checked={trust.enabled} aria-describedby="trust-save"
          onChange={(event) => onChange(event.target.checked)} />
        <label htmlFor="trust-toggle">Use Web of Trust</label>
        <p id="trust-save">This browser saves the toggle and minimum rank immediately.</p>
      </div>
      <div className="trust-minimum">
        <label htmlFor="trust-minimum">Minimum rank</label>
        <span>{trust.minimum}/100</span>
        <input type="range" min="0" max="100" step="1" value={trust.minimum} id="trust-minimum"
          aria-describedby="trust-minimum-help"
          onChange={(event) => onChange(trust.enabled, trust.viewer, event.target.valueAsNumber)} />
      </div>
      <p id="trust-minimum-help">Set the minimum to 0 to show all mentions with their source ranks.</p>
      <p role="status">{trustStatus(trust)}
        {trust.enabled && trust.state === "ready" && ` · ${trust.total - trust.ranked} unscored`}
      </p>
      <TrustExplanation trust={trust} />
      {trust.enabled && <PersonalProvider trust={trust} onChange={onChange} />}
    </section>
  )
}
