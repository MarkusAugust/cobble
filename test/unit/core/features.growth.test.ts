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

/**
 * As in parser.growth.test.ts: on 10 times the input, every feature the language server offers
 * may take at most 30 times as long. Linear growth gives a ratio near 10, quadratic about 100.
 */
const MAX_RATIO = 30

const spec = buildSpec()

/** Each feature as the server calls it, at `at` when it answers for one position. */
const FEATURES: Record<string, (a: Analysis, at: number) => unknown> = {
  semanticTokens: (a) => semanticTokens(a, spec, { externalVariables: new Set(["x"]) }),
  diagnostics: (a) => diagnostics(a, spec, { templateExists: () => false }),
  // The server passes the diagnostics in the requested range; a whole-file range passes them all.
  codeActions: (a) => codeActions(a, diagnostics(a, spec, { templateExists: () => false })),
  completions: (a, at) => completions(a, at, spec),
  hover: (a, at) => hover(a, at, spec),
  signatureHelp: (a, at) => signatureHelp(a, at, spec),
  definition: (a, at) => definition(a, at),
  references: (a, at) => {
    const symbol = symbolAt(a, at)
    return symbol && localReferences(a, symbol)
  },
  documentSymbols: (a) => documentSymbols(a),
  foldingRanges: (a) => foldingRanges(a),
  inlayHints: (a) => inlayHints(a, 0, a.text.length),
  documentLinks: (a) => documentLinks(a),
  linkedEditingRanges: (a, at) => linkedEditingRanges(a, at),
  lensAnchors: (a) => lensAnchors(a),
  autoCloseTag: (a, at) => autoCloseTag(a, at),
  activeCallAt: (a, at) => activeCallAt(a, at),
  scopeAt: (a, at) => scopeAt(a.ast, a.model, at),
  typeOfExpression: (a, at) => {
    const e = locate(a.ast, at).expr
    return e && typeOfExpression(e, a, noTypes)
  },
}

/** Each shape repeats one piece of template `n` times. */
const SHAPES: Record<string, (n: number) => string> = {
  "a long elseif chain": (n) => `{% if a %}x${"{% elseif b %}{{ b }}".repeat(n)}{% endif %}`,
  "many sibling blocks": (n) =>
    Array.from({ length: n }, (_, i) => `{% block b${i} %}{{ x }}{% endblock %}\n`).join(""),
  "many sibling macros": (n) =>
    Array.from(
      { length: n },
      (_, i) => `{% macro m${i}(a, b=1) %}{{ a ~ b }}{% endmacro %}\n`,
    ).join(""),
  "many sets": (n) => "{% set a = 1 %}{{ a }}\n".repeat(n),
  "one variable used many times": (n) => `{% set a = 1 %}${"{{ a }}".repeat(n)}`,
  "many uses of a loop variable": (n) =>
    `{% for x in xs %}${"{{ loop.index }}{{ x.y }}".repeat(n)}{% endfor %}`,
  "a long filter chain": (n) => `{{ a${" | upper | default('x')".repeat(n)} }}`,
  "many prints with long member chains": (n) => "{{ a.b.c.d.e.f.g.h }}\n".repeat(n),
  "many macro calls with named arguments": (n) =>
    `{% macro m(a, b) %}{% endmacro %}${"{{ m(a=1, b=x.y) }}\n".repeat(n)}`,
  "long HTML with few tags": (n) =>
    `<div>${'<p class="x">lorem ipsum dolor sit amet</p>\n'.repeat(n)}{{ a }}</div>`,
  "many imports": (n) =>
    Array.from(
      { length: n },
      (_, i) =>
        `{% import "t${i}.peb" as t${i} %}{% from "f${i}.peb" import m${i} as k${i} %}{{ t${i}.x() }}{{ k${i}() }}\n`,
    ).join(""),
  "many endblocks with the wrong name": (n) =>
    Array.from({ length: n }, (_, i) => `{% block b${i} %}{% endblock c${i} %}\n`).join(""),
  "many unknown and stray tags": (n) => "{% foo %}{% endif %}\n".repeat(n),
}

/**
 * Tags nested inside each other, which the parser stops at 500 levels (E008): instead of
 * repeating a piece, these grow from `DEPTH` to 10 times `DEPTH` levels.
 */
const DEPTH = 48
const NESTED: Record<string, (depth: number) => string> = {
  "nested for loops": (d) =>
    `${"{% for x in xs %}{{ x.y | upper }}".repeat(d)}${"{% endfor %}".repeat(d)}`,
  "nested ifs with sets": (d) =>
    `${"{% if a %}{% set b = a %}{{ b }}".repeat(d)}${"{% endif %}".repeat(d)}`,
  "nested blocks and macros": (d) =>
    `${"{% block b %}{% macro m(p) %}{{ p }}".repeat(d / 2)}${"{% endmacro %}{% endblock %}".repeat(d / 2)}`,
  "nested ifs that never close": (d) => "{% if a %}{{ a }}".repeat(d),
}

/** The position the per-position features ask about: inside the last print. */
const positionIn = (text: string) => {
  const i = text.lastIndexOf("{{ ")
  return i >= 0 ? i + 3 : text.length >> 1
}

function fastest(run: () => void): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    run()
    best = Math.min(best, performance.now() - started)
  }
  return best
}

/** Doubles the base size until parsing takes long enough to measure reliably. */
function baseSize(build: (n: number) => string): number {
  let n = 50
  while (n < 100_000 && fastest(() => analyze(build(n))) < 1) n *= 2
  return n
}

/** Features that grow more than `MAX_RATIO` times from `small` to `large`, with their times. */
function superlinear(small: string, large: string): string[] {
  const a = analyze(small)
  const b = analyze(large)
  const out: string[] = []
  for (const [name, feature] of Object.entries(FEATURES)) {
    // Repeat fast features so the base time is long enough to measure.
    let times = 1
    while (times < 1000 && fastest(() => feature(a, positionIn(small))) * times < 0.5) times *= 2
    const repeat = (analysis: Analysis, text: string) => () => {
      const at = positionIn(text)
      for (let i = 0; i < times; i++) feature(analysis, at)
    }
    // A garbage collection or another process can slow one measurement down, so a feature
    // fails only if it grows too fast three times in a row. Quadratic growth always does.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const base = fastest(repeat(a, small))
      const grown = fastest(repeat(b, large))
      if (grown / base < MAX_RATIO) break
      if (attempt === 3)
        out.push(`${name}: ${base.toFixed(2)} ms -> ${grown.toFixed(2)} ms (${times} calls)`)
    }
  }
  return out
}

describe("feature time growth", () => {
  for (const [shape, build] of Object.entries(SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, () => {
      const n = baseSize(build)
      expect(superlinear(build(n), build(n * 10))).toEqual([])
    })
  }
  for (const [shape, build] of Object.entries(NESTED)) {
    test(`${shape}: 10 times as deep takes at most ${MAX_RATIO} times as long`, () => {
      expect(superlinear(build(DEPTH), build(DEPTH * 10))).toEqual([])
    })
  }
})
