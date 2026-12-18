import { expect } from "bun:test"
import { ast, type ParseResult, parse, type Token } from "../../../src/core"

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** True when `offset` falls between the two halves of a surrogate pair. */
export function splitsSurrogatePair(text: string, offset: number): boolean {
  return (
    offset > 0 &&
    offset < text.length &&
    isHigh(text.charCodeAt(offset - 1)) &&
    isLow(text.charCodeAt(offset))
  )
}

/** Tokens whose value is exactly their source text. */
const VERBATIM_KINDS = new Set<Token["kind"]>([
  "text",
  "commentOpen",
  "commentText",
  "commentClose",
  "printOpen",
  "printClose",
  "executeOpen",
  "executeClose",
  "name",
  "number",
  "punctuation",
  "verbatimText",
  "unknown",
])

function expectRange(text: string, start: number, end: number, what: string) {
  const where = `${what} [${start}, ${end}] in a text of length ${text.length}`
  expect(start, where).toBeGreaterThanOrEqual(0)
  expect(start, where).toBeLessThanOrEqual(end)
  expect(end, where).toBeLessThanOrEqual(text.length)
  expect(splitsSurrogatePair(text, start), `${where} starts inside a surrogate pair`).toBe(false)
  expect(splitsSurrogatePair(text, end), `${where} ends inside a surrogate pair`).toBe(false)
}

/** Tokens are in order, don't overlap, lie inside the text and hold the text they cover. */
function checkTokens(text: string, tokens: Token[], within: { start: number; end: number }) {
  let previousEnd = within.start
  let previous: Token | undefined
  for (const t of tokens) {
    expectRange(text, t.start, t.end, `token ${t.kind}`)
    expect(t.start, `token ${t.kind} at ${t.start} overlaps the one before`).toBeGreaterThanOrEqual(
      previousEnd,
    )
    expect(t.end, `token ${t.kind} ends after its string`).toBeLessThanOrEqual(within.end)
    if (VERBATIM_KINDS.has(t.kind)) expect(text.slice(t.start, t.end)).toBe(t.value)
    if (t.kind === "operator") {
      expect(text.slice(t.start, t.end).replace(/\s+/g, " ")).toBe(t.value)
    }
    if (t.kind === "string") {
      expect(text[t.start], `string at ${t.start} starts with its quote`).toBe(t.quote)
      if (!t.unterminated) {
        expect(t.end - t.start).toBeGreaterThanOrEqual(2)
        expect(text[t.end - 1], `string at ${t.start} ends with its quote`).toBe(t.quote)
      }
    }
    // Between two tokens the lexer may only have skipped whitespace.
    if (previous) {
      const gap = text.slice(previous.end, t.start)
      expect(
        /^\s*$/.test(gap),
        `non-space ${JSON.stringify(gap)} between tokens at ${previous.end}`,
      ).toBe(true)
    }
    previous = t
    for (const part of t.parts ?? []) {
      expectRange(text, part.start, part.end, "string part")
      expect(part.start).toBeGreaterThanOrEqual(t.start)
      expect(part.end).toBeLessThanOrEqual(t.end)
      if (part.kind === "expr") checkTokens(text, part.tokens, part)
    }
    previousEnd = t.end
  }
}

interface Ranged {
  range: { start: number; end: number }
  type?: string
}

const hasRange = (value: unknown): value is Ranged => {
  const r = (value as Ranged | null)?.range
  return typeof r?.start === "number" && typeof r?.end === "number"
}

/** Every range in the AST lies inside the text and inside the nearest enclosing node. */
function checkNode(text: string, value: unknown, parent: Ranged | null, path: string) {
  if (value === null || typeof value !== "object") return
  if (Array.isArray(value)) {
    let previousEnd = -1
    value.forEach((item, i) => {
      checkNode(text, item, parent, `${path}[${i}]`)
      // Siblings are in order and don't overlap.
      if (hasRange(item)) {
        expect(
          item.range.start,
          `${path}[${i}] overlaps the sibling before it`,
        ).toBeGreaterThanOrEqual(previousEnd)
        previousEnd = item.range.end
      }
    })
    return
  }
  let enclosing = parent
  if (hasRange(value)) {
    const { start, end } = value.range
    expectRange(text, start, end, path)
    if (parent) {
      const where = `${path} [${start}, ${end}] outside its parent ${parent.type} [${parent.range.start}, ${parent.range.end}]`
      expect(start, where).toBeGreaterThanOrEqual(parent.range.start)
      expect(end, where).toBeLessThanOrEqual(parent.range.end)
    }
    if (value.type) enclosing = value
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== "range") checkNode(text, child, enclosing, `${path}.${key}`)
  }
}

/** The invariants every parse must satisfy, whatever the input. */
export function checkParse(text: string, result: ParseResult) {
  const last = result.tokens[result.tokens.length - 1]
  expect(last.kind).toBe("eof")
  expect(last.start).toBe(text.length)
  checkTokens(text, result.tokens, { start: 0, end: text.length })
  for (const d of result.diagnostics) expectRange(text, d.start, d.end, `diagnostic ${d.code}`)
  // No problem is reported twice.
  const keys = result.diagnostics.map((d) => `${d.code} ${d.start}-${d.end}`)
  expect(
    keys.filter((k, i) => keys.indexOf(k) !== i),
    "diagnostics reported twice",
  ).toEqual([])
  expect(result.ast.range).toEqual({ start: 0, end: text.length })
  checkNode(text, result.ast, null, "Template")
}

/** Every node at or after `from`, with its nesting depth and its offsets from `from`. */
export function nodesFrom(nodes: ast.Node[], from: number): string[] {
  const out: string[] = []
  ast.walk(nodes, (node, parents) => {
    if (node.type !== "Text" && node.range.start >= from)
      out.push(`${node.type}@${parents.length} ${node.range.start - from}-${node.range.end - from}`)
  })
  return out
}

/**
 * Checks a half-typed tag, `fragment` inserted at `offset` of a valid template. It may take in
 * the text up to the next Pebble delimiter or the end of its line, whichever comes later. Every
 * diagnostic stays in that zone, and the tags after it keep their nesting and offsets.
 */
export function checkHalfTyped(template: string, offset: number, fragment: string) {
  const text = template.slice(0, offset) + fragment + template.slice(offset)
  const result = parse(text, { customTags: ["mytag"] })
  checkParse(text, result)
  const nextTag = template.slice(offset).search(/\{[{%#]/)
  const lineEnd = template.slice(offset).search(/\r|\n/)
  const zone =
    offset + Math.max(nextTag === -1 ? template.length : nextTag, lineEnd === -1 ? 0 : lineEnd)
  const zoneEnd = zone + fragment.length
  const outside = result.diagnostics.filter((d) => d.start < offset || d.start > zoneEnd)
  expect(outside, JSON.stringify(text)).toEqual([])
  expect(nodesFrom(result.ast.body, zoneEnd), JSON.stringify(text)).toEqual(
    nodesFrom(parse(template, { customTags: ["mytag"] }).ast.body, zone),
  )
}
