import {finalizeEvent, generateSecretKey} from "nostr-tools"
import {afterEach, beforeEach, expect, it, vi} from "vitest"

import vectors from "../test/services-v1.json"
import {DirectoryIndex} from "./directoryIndex"
import {DirectoryRecords, MAX_DIRECTORY_KEYS} from "./directoryRecords"
import {SERVICE_ID} from "./serviceAdvert"

const [first, next, withdrawal] = vectors
const then = first.created_at
const secret = generateSecretKey()

beforeEach(() => {
  vi.useFakeTimers({toFake: ["Date"]})
  vi.setSystemTime(then * 1000)
})
afterEach(() => { vi.useRealTimers() })

it("applies the outer event limits atomically and retains the winning removal", () => {
  const size = first.content.length + first.tags.flat().join("").length
  const examples = [
    [["note", "x".repeat(32768 - size - 4)]],
    Array.from({length: 256 - first.tags.length}, () => ["note"]),
    [Array.from({length: 64}, () => "x")],
  ]
  for (const [i, extra] of examples.entries()) {
    const event = (offset: number) => finalizeEvent({kind: first.kind, tags: [...first.tags, ...extra.map(tag => [...tag])],
      created_at: then + offset, content: first.content}, secret)
    const index = new DirectoryIndex()
    const exact = event(0)
    expect(index.ingest(exact)).toBe(3)
    if (i === 0) extra[0][1] += "x"
    if (i === 1) extra.push(["note"])
    if (i === 2) extra[0].push("x")
    const over = event(1)
    index.ingest(over)
    expect(index.entries.size).toBe(0)
    expect([...index.records.removed.values()]).toMatchObject([{eventId: over.id}])
    expect(index.ingest(exact)).toBe(0)
  }
})

it("admits revisions of existing owner lists while full and blocks replay after withdrawal", () => {
  const markers = Array.from({length: MAX_DIRECTORY_KEYS - 1}, (_, i) => ({
    id: `37195:${i.toString(16).padStart(64, "0")}:${SERVICE_ID}`, eventId: first.id, createdAt: then,
  }))
  const records = new DirectoryRecords([], markers)
  const another = finalizeEvent({kind: first.kind, tags: first.tags, created_at: then, content: first.content}, secret)
  expect(records.apply(first)).toBe(true)
  expect(records.apply(another)).toBe(false)
  expect(records.apply(next)).toBe(true)
  expect([...records.active.values()][0].services).toHaveLength(2)
  expect(records.apply(withdrawal)).toBe(true)
  expect(records.active.size).toBe(0)
  expect(records.removed.size).toBe(MAX_DIRECTORY_KEYS)
  expect(records.apply(first)).toBe(false)
  expect(records.apply(another)).toBe(false)
})
