import {Fragment, type ReactNode, useId} from "react"

import {Icon} from "./Icon"

type ResultRowProps = {
  label: "Service" | "Node" | "Exit" | "FIPS site" | "WebSocket"
  source: string[]
  name?: string
  address: string
  action?: ReactNode
  children?: ReactNode
}

export function Facts({items}: {items: string[]}) {
  const facts = [...new Set(items.filter(Boolean))]
  if (!facts.length) return null
  return <div className="facts">{facts.map((fact) => <span key={fact}>{fact}</span>)}</div>
}

// Prefer existing path boundaries. A soft break adds no text to the selection.
function AddressText({value}: {value: string}) {
  if (!value.includes("/")) return value
  return value.split(/(?<=[^:/]\/)/).map((part, index) => (
    <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
  ))
}

export function SiteLink({url}: {url: string}) {
  return (
    <a href={url} title={url} aria-label={url} rel="noreferrer">
      <AddressText value={url} />
    </a>
  )
}

// The directory supplies validated destinations. A bare host, a key or a
// WebSocket address must stay selectable without becoming a browser link.
export default function ResultRow({label, source, name, address, action, children}: ResultRowProps) {
  const headingId = useId()
  const destination = /^https?:\/\//i.test(address)
    ? <SiteLink url={address} />
    : <AddressText value={address} />

  return (
    <article className="result-row" aria-labelledby={headingId}>
      <span className="result-type" data-type={label}><Icon name={label} /> {label}</span>
      <div className="result-meta">
        <Facts items={source} />
        {action}
      </div>
      <div className="result-content">
        {name && name !== address ? (
          <>
            <h2 id={headingId} className="result-name">{name}</h2>
            <p className="result-address">{destination}</p>
          </>
        ) : (
          <h2 id={headingId} className="result-address" aria-label={address}>{destination}</h2>
        )}
        {children}
      </div>
    </article>
  )
}
