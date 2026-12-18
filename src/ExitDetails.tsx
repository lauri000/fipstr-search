import {useState} from "react"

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

  return (
    <>
      {exit.packages.map(({id, bytes, sat, days}) => (
        <p className="result-card__about" key={id}>
          {id} · {packageSize(bytes)} · {sat} sat · {days} {days === 1 ? "day" : "days"}
        </p>
      ))}
      <div className="result-card__footer">
        <p className="status">
          Advert expires <time dateTime={expiry.toISOString()}>{expiry.toLocaleString()}</time>
        </p>
        <button className="announce-button" onClick={copyNpub} type="button">Copy npub</button>
      </div>
      {copyStatus ? (
        <p className={`status ${copyStatus === "copied" ? "status--success" : "status--error"}`} role="status">
          {copyStatus === "copied" ? "Copied npub." : "Couldn’t copy. Select the npub above and copy it manually."}
        </p>
      ) : null}
    </>
  )
}
