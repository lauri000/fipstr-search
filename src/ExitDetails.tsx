import {useState} from "react"

import {Icon} from "./Icon"
import ResultRow, {Facts} from "./ResultRow"
import type {ExitAdvert} from "./lib/exitAdvert"

function packageSize(bytes: number) {
  if (bytes % 1_000_000_000 === 0) return `${bytes / 1_000_000_000} GB`
  if (bytes % 1_000_000 === 0) return `${bytes / 1_000_000} MB`
  return `${bytes.toLocaleString()} B`
}

export default function ExitDetails({exit, npub}: {exit: ExitAdvert; npub: string}) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null)
  const expiry = new Date(exit.expiresAt * 1000)

  async function copyNpub() {
    try {
      await navigator.clipboard.writeText(npub)
      setCopyStatus("copied")
    } catch {
      setCopyStatus("failed")
    }
  }

  const terms = [
    exit.uplinkMbit !== undefined ? `${exit.uplinkMbit} Mbit/s` : "",
    exit.upPermille !== undefined ? `${exit.upPermille / 10}% uptime` : "",
    exit.priceMsatPerGb !== undefined ? `${exit.priceMsatPerGb} msat/GB` : "",
  ]
  const copy = (
    <>
      <button className="row-button" onClick={copyNpub} type="button"><Icon name="Copy" /> Copy npub</button>
      {copyStatus && (
        <p className={copyStatus === "copied" ? "status--success" : "status--error"} role="status">
          {copyStatus === "copied" ? "Copied npub." : "Couldn’t copy. Select the npub and copy it manually."}
        </p>
      )}
    </>
  )
  return (
    <ResultRow label="Exit" name={exit.name} address={npub} action={copy}
      source={["Self-advert", exit.access, exit.country ?? ""]}>
      {exit.about && <p>{exit.about}</p>}
      <Facts items={terms} />
      {exit.packages.length > 0 && (
        <ul className="exit-packages" aria-label="Packages">
          {exit.packages.map(({id, bytes, sat, days}) => (
            <li key={id}>
              <strong>{id}</strong>
              <span>{packageSize(bytes)}</span>
              <span>{sat} sat</span>
              <span>{days} {days === 1 ? "day" : "days"}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="expiry">
        Advert expires <time dateTime={expiry.toISOString()}>{expiry.toLocaleString()}</time>
      </p>
    </ResultRow>
  )
}
