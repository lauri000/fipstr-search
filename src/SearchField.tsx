import {type RefObject, useEffect} from "react"

import {Icon} from "./Icon"

type SearchFieldProps = {
  input: RefObject<HTMLInputElement | null>
  query: string
  onChange: (value: string) => void
}

export default function SearchField({input, query, onChange}: SearchFieldProps) {
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented) return
      const modified = event.metaKey || event.ctrlKey
      if (modified ? event.key.toLowerCase() !== "k" : event.key !== "/") return
      if (!modified && event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.matches("input, textarea, select"))) return
      event.preventDefault()
      input.current?.focus()
      if (modified) input.current?.select()
    }
    window.addEventListener("keydown", focusSearch)
    return () => window.removeEventListener("keydown", focusSearch)
  }, [input])

  return (
    <form className="search-form" role="search" onSubmit={(event) => event.preventDefault()}>
      <label>
        <Icon name="Search" />
        <input
          ref={input}
          id="node-search"
          aria-label="Search FIPS listings"
          aria-keyshortcuts="Control+k Meta+k /"
          autoComplete="off"
          autoFocus
          className="search-input"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          placeholder="Search FIPS listings"
          type="search"
          value={query}
        />
        {!query && <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>}
      </label>
      {query && (
        <button aria-label="Clear search" type="button" onClick={() => {
          onChange("")
          input.current?.focus()
        }}>
          <Icon name="Clear" />
        </button>
      )}
    </form>
  )
}
