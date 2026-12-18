import { describe, expect, test } from "bun:test"
import {
  type Analysis,
  activeCallAt,
  analyze,
  autoCloseTag,
  buildSpec,
  codeActions,
  completions,
  definition,
  diagnostics,
  documentLinks,
  documentSymbols,
  foldingRanges,
  hover,
  inlayHints,
  lensAnchors,
  linkedEditingRanges,
  localReferences,
  locate,
  noTypes,
  scopeAt,
  semanticTokens,
  signatureHelp,
  symbolAt,
  typeOfExpression,
} from "../../../src/core"
import { growth, MAX_RATIO } from "../growth"

const spec = buildSpec()

const references = (a: Analysis, at: number) => {
  const symbol = symbolAt(a, at)
  return symbol && localReferences(a, symbol)
}
const allDiagnostics = (a: Analysis) => diagnostics(a, spec, { templateExists: () => false })

const highlight = (a: Analysis) => semanticTokens(a, spec, { externalVariables: new Set(["x"]) })

/** Every feature the language server offers, as it calls them, at `at` for those that take a position. */
const FEATURES: ((a: Analysis, at: number) => unknown)[] = [
  highlight,
  allDiagnostics,
  // The server passes the diagnostics in the requested range; a whole-file range passes them all.
  (a) => codeActions(a, allDiagnostics(a)),
  (a, at) => completions(a, at, spec),
  (a, at) => hover(a, at, spec),
  (a, at) => signatureHelp(a, at, spec),
  (a, at) => definition(a, at),
  references,
  (a) => documentSymbols(a),
  (a) => foldingRanges(a),
  (a) => inlayHints(a, 0, a.text.length),
  (a) => documentLinks(a),
  (a, at) => linkedEditingRanges(a, at),
  (a) => lensAnchors(a),
  (a, at) => autoCloseTag(a, at),
  (a, at) => activeCallAt(a, at),
  (a, at) => scopeAt(a.ast, a.model, at),
  (a, at) => {
    const e = locate(a.ast, at).expr
    return e && typeOfExpression(e, a, noTypes)
  },
]
const everyFeature = (a: Analysis, at: number) => {
  for (const feature of FEATURES) feature(a, at)
}

/** Analyses the text once, then runs `feature` just after the last `marker` in it. */
function prepared(text: string, marker: string, feature: (a: Analysis, at: number) => unknown) {
  const analysis = analyze(text)
  const at = text.lastIndexOf(marker) + marker.length
  return () => feature(analysis, at)
}

/** Blocks, macros, loops and ifs nested inside each other, `depth` levels in all. */
const nested = (depth: number) => {
  const open = ["{% block b %}", "{% macro m(p) %}{{ p }}", "{% for x in xs %}", "{% if x %}"]
  const close = ["{% endblock %}", "{% endmacro %}", "{% endfor %}", "{% endif %}"]
  let text = ""
  for (let i = 0; i < depth; i++) text += `${open[i % 4]}{% set s = x %}{{ s.y | upper }}`
  for (let i = depth - 1; i >= 0; i--) text += close[i % 4]
  return text
}

const elseifChain = (n: number) =>
  prepared(
    `{% set a = 1 %}{% if a %}x${"{% elseif b %}{{ a }}".repeat(n)}{% endif %}`,
    "{{ ",
    (a, at) => [highlight(a), references(a, at)],
  )

const wrongEndblocks = (n: number) =>
  prepared(
    Array.from({ length: n }, (_, i) => `{% block b${i} %}{% endblock c${i} %}\n`).join(""),
    "",
    (a) => codeActions(a, allDiagnostics(a)),
  )

// Each case has a small input and one 10 times as large.
const CASES: [string, () => unknown, () => unknown][] = [
  [
    "semantic tokens and references in a long elseif chain that uses one variable",
    elseifChain(300),
    elseifChain(3000),
  ],
  ["quick fixes for many endblocks with the wrong name", wrongEndblocks(100), wrongEndblocks(1000)],
  [
    // The parser stops at 500 levels (E008), so this one grows in depth from 48 to 480.
    "every feature on tags nested 10 times as deep",
    prepared(nested(48), "{{ ", everyFeature),
    prepared(nested(480), "{{ ", everyFeature),
  ],
]

describe("feature time growth", () => {
  for (const [name, small, large] of CASES) {
    test(`${name}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const { ratio, summary } = await growth(name, small, large)
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }
})
