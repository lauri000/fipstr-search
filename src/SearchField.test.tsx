import {fireEvent, render, screen} from "@testing-library/react"
import {createRef} from "react"
import {expect, it, vi} from "vitest"

import App from "./App"
import SearchField from "./SearchField"

it("focuses and selects the query with Ctrl or Cmd K only while the search view is open", () => {
  const change = vi.fn()
  const {unmount} = render(<SearchField input={createRef()} query="hello" onChange={change} />)
  const input = screen.getByRole<HTMLInputElement>("searchbox")
  for (const modifier of [{ctrlKey: true}, {metaKey: true}]) {
    input.blur()
    fireEvent.keyDown(window, {key: "k", ...modifier})
    expect(input).toHaveFocus()
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5])
  }
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", {name: "Clear search"}))
  expect(input).toHaveFocus()
  expect(change).toHaveBeenCalledWith("")
  unmount()
  expect(fireEvent.keyDown(window, {key: "k", ctrlKey: true})).toBe(true)
})

it("resets the query and selected category together from an empty search", () => {
  const snapshot = {status: "", hydrated: true, syncing: false, relays: []}
  render(<App service={{
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    start: () => () => {},
    search: () => [],
    updateRelays: vi.fn(),
  }} />)
  const input = screen.getByRole("searchbox")
  fireEvent.change(input, {target: {value: "nothing"}})
  fireEvent.click(screen.getByRole("button", {name: "Exits"}))
  fireEvent.click(screen.getByRole("button", {name: "Show all listings"}))
  expect(input).toHaveFocus()
  expect(input).toHaveValue("")
  expect(screen.getByRole("button", {name: "All", pressed: true})).toBeVisible()
  expect(window.location.hash).toBe("")
})

it("focuses search with slash without intercepting slashes in addresses", () => {
  render(<SearchField input={createRef()} query="https:" onChange={vi.fn()} />)
  const input = screen.getByRole("searchbox")
  input.blur()
  expect(fireEvent.keyDown(window, {key: "/"})).toBe(false)
  expect(input).toHaveFocus()
  expect(fireEvent.keyDown(input, {key: "/"})).toBe(true)
})
