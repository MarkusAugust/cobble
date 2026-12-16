import { describe, expect, test } from "bun:test"
import {
  analyze,
  buildSpec,
  completions,
  diagnostics,
  documentSymbols,
  foldingRanges,
  hover,
  locate,
  parse,
  semanticTokens,
} from "../../../src/core"
import { anyTemplate, mergeText, validTemplate } from "../arbitraries/pebble"
import { fc } from "../property"
import { checkParse } from "./invariants"

const spec = buildSpec()

describe("parser properties", () => {
  test("a valid template parses without diagnostics into the nodes it was built from", () => {
    fc.assert(
      fc.property(validTemplate, (t) => {
        const result = parse(t.src)
        expect(result.diagnostics).toEqual([])
        expect(mergeText(result.ast.body.map((n) => n.type))).toEqual(t.types)
        checkParse(t.src, result)
      }),
    )
  })

  test("any input parses without throwing, and tokens, diagnostics and AST stay in bounds", () => {
    fc.assert(
      fc.property(anyTemplate, (text) => {
        checkParse(text, parse(text))
      }),
    )
  })

  test("an unterminated string ends at the close delimiter and leaves later tags alone", () => {
    const content = fc.string({
      unit: fc.constantFrom(...("abc xyz-+.,:;!?æøå😀".match(/./gu) ?? [])),
      maxLength: 8,
    })
    const unterminated = fc.oneof(
      content.map((c) => `{{ "${c} }}`),
      content.map((c) => `<p>{{ '${c} }}</p>`),
      content.map((c) => `{% set x = "${c} %}`),
    )
    const lineBreak = fc.constantFrom("\n", "\r\n", "\r")
    fc.assert(
      fc.property(unterminated, lineBreak, validTemplate, (prefix, br, t) => {
        const head = prefix + br
        const alone = parse(t.src)
        const after = parse(head + t.src)
        checkParse(head + t.src, after)
        const shape = (
          nodes: { type: string; range: { start: number; end: number } }[],
          d: number,
        ) =>
          nodes
            .filter((n) => n.type !== "Text" && n.range.start >= d)
            .map((n) => `${n.type} ${n.range.start - d}-${n.range.end - d}`)
        expect(shape(after.ast.body, head.length)).toEqual(shape(alone.ast.body, 0))
        expect(after.diagnostics.map((d) => d.code)).toEqual(["E001"])
      }),
    )
  })
})

/** Ways to nest one construct inside itself. `close` is repeated after the innermost `x`. */
const NESTINGS = [
  { open: "(", close: ")", wrap: (s: string) => `{{ ${s} }}` },
  { open: "[", close: "]", wrap: (s: string) => `{{ ${s} }}` },
  { open: '{"k": ', close: "}", wrap: (s: string) => `{{ ${s} }}` },
  { open: "f(", close: ")", wrap: (s: string) => `{{ ${s} }}` },
  { open: "a.b(", close: ")", wrap: (s: string) => `{{ ${s} }}` },
  { open: "a[", close: "]", wrap: (s: string) => `{{ ${s} }}` },
  { open: "not ", close: "", wrap: (s: string) => `{{ ${s} }}` },
  { open: "-", close: "", wrap: (s: string) => `{{ ${s} }}` },
  { open: "a ? b : ", close: "", wrap: (s: string) => `{{ ${s} }}` },
  { open: '"#{', close: '}"', wrap: (s: string) => `{{ ${s} }}` },
  // Left-nested chains: the parser loops, but the AST still grows one level per step.
  { open: "", close: " ~ a", wrap: (s: string) => `{{ ${s} }}` },
  { open: "", close: " | upper", wrap: (s: string) => `{{ ${s} }}` },
  { open: "", close: ".b", wrap: (s: string) => `{{ ${s} }}` },
  { open: "", close: "[0]", wrap: (s: string) => `{{ ${s} }}` },
  { open: "", close: " is defined", wrap: (s: string) => `{{ ${s} }}` },
  { open: "{{ ", close: "", wrap: (s: string) => s, invalid: true },
  { open: "{% if a %}", close: "{% endif %}", wrap: (s: string) => s },
  { open: "{% for i in a %}", close: "{% endfor %}", wrap: (s: string) => s },
  { open: "{% block b %}", close: "{% endblock %}", wrap: (s: string) => s },
  { open: "{% macro m() %}", close: "{% endmacro %}", wrap: (s: string) => s },
]

describe("deep nesting", () => {
  test("no depth makes the parser or the features that walk the AST throw", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NESTINGS),
        fc.integer({ min: 0, max: 12000 }),
        fc.boolean(),
        (n, depth, closed) => {
          const text = n.wrap(`${n.open.repeat(depth)}x${closed ? n.close.repeat(depth) : ""}`)
          const a = analyze(text)
          checkParse(text, { ast: a.ast, diagnostics: a.syntaxDiagnostics, tokens: a.tokens })
          diagnostics(a, spec)
          semanticTokens(a, spec)
          documentSymbols(a)
          foldingRanges(a)
          for (const offset of [0, text.length >> 1, text.length]) {
            locate(a.ast, offset)
            hover(a, offset, spec)
            completions(a, offset, spec)
          }
          if (closed && depth >= 1000) {
            expect(a.syntaxDiagnostics.map((d) => d.code)).toContain("E008")
          }
          if (closed && !("invalid" in n) && depth <= 100) {
            expect(a.syntaxDiagnostics).toEqual([])
          }
        },
      ),
      { numRuns: 40 },
    )
  })
})
