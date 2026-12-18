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
  resolveVariables,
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
const FEATURES: Record<string, (a: Analysis, at: number) => unknown> = {
  semanticTokens: highlight,
  diagnostics: allDiagnostics,
  // The server passes the diagnostics in the requested range; a whole-file range passes them all.
  codeActions: (a) => codeActions(a, allDiagnostics(a)),
  completions: (a, at) => completions(a, at, spec),
  hover: (a, at) => hover(a, at, spec),
  signatureHelp: (a, at) => signatureHelp(a, at, spec),
  definition: (a, at) => definition(a, at),
  references,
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
const everyFeature = (a: Analysis, at: number) => {
  for (const feature of Object.values(FEATURES)) feature(a, at)
}

/** Analyses the text once, then runs `feature` just after the last `marker` in it. */
const analyses = new Map<string, Analysis>()
function prepared(text: string, marker: string, feature: (a: Analysis, at: number) => unknown) {
  let analysis = analyses.get(text)
  if (!analysis) {
    analysis = analyze(text)
    analyses.set(text, analysis)
  }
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

const many = (n: number, piece: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => piece(i)).join("")

/**
 * Templates that repeat one piece `n` times. Every feature runs on each of them together, which
 * finds a feature that turns quadratic only when it is a good part of the time; the features
 * that broke that way before have cases of their own below.
 */
const SHAPES: Record<string, (n: number) => string> = {
  "many sibling blocks": (n) => many(n, (i) => `{% block b${i} %}{{ x }}{% endblock %}\n`),
  "many sibling macros": (n) =>
    many(n, (i) => `{% macro m${i}(a, b=1) %}{{ a ~ b }}{% endmacro %}{{ m${i}(a=1) }}\n`),
  "many sets": (n) => many(n, (i) => `{% set v${i} = v${i > 0 ? i - 1 : 0} %}{{ v${i} }}\n`),
  "many imports": (n) =>
    many(
      n,
      (i) =>
        `{% import "t${i}.peb" as t${i} %}{% from "f${i}.peb" import m${i} as k${i} %}{{ t${i}.x() }}{{ k${i}() }}\n`,
    ),
  // A tenth as long, since each filter nests the chain one level deeper and E008 stops at 500.
  "a long filter chain": (n) => `{{ a${" | upper | default('x')".repeat(n / 10)} }}`,
  "many unknown and stray tags": (n) => "{% foo %}{% endif %}{% else %}\n".repeat(n),
  "many ifs that set variables": (n) =>
    many(
      n,
      (i) => `{% if a %}{% set v${i} = 1 %}{% else %}{% set w${i} = v${i} %}{% endif %}{{ v${i} }}`,
    ),
  "many imports in a macro": (n) =>
    `{% macro m() %}${many(n, (i) => `{% import "t${i}" as t${i} %}{{ t${i}.x() }}`)}{% endmacro %}`,
  "many imports in a loop": (n) =>
    `{% for x in xs %}${many(n, (i) => `{{ t${i}.x() }}{% import "t${i}" as t${i} %}`)}{% endfor %}`,
  "a running total set in many loops": (n) =>
    `{% set total = 0 %}${"{% for v in vs %}{% set total = total + v %}{% endfor %}".repeat(n)}{{ total }}`,
}

// Each case has a small input and one 10 times as large.
const CASES: [string, () => unknown, () => unknown][] = [
  [
    "semantic tokens and references in a long elseif chain that uses one variable",
    prepared(
      `{% set a = 1 %}{% if a %}x${"{% elseif b %}{{ a }}".repeat(300)}{% endif %}`,
      "{{ ",
      (a, at) => [highlight(a), references(a, at)],
    ),
    prepared(
      `{% set a = 1 %}{% if a %}x${"{% elseif b %}{{ a }}".repeat(3000)}{% endif %}`,
      "{{ ",
      (a, at) => [highlight(a), references(a, at)],
    ),
  ],
  [
    // Each loop's end looks only at names that may read differently on its next round.
    "the variables of many sets inside loops nested 10 times as deep",
    ...(
      [
        [48, 2000],
        [480, 20000],
      ] as const
    ).map(([d, n]) =>
      prepared(
        `${"{% for x in xs %}".repeat(d)}${many(n, (i) => `{% set v${i} = 1 %}`)}${"{% endfor %}".repeat(d)}`,
        "",
        (a) => resolveVariables(a.ast, a.model),
      ),
    ),
  ] as [string, () => unknown, () => unknown],
  // Loops nested 48 and then 480 deep: the end of each loop does only what its own body asks.
  ...Object.entries({
    "one name found nowhere, used in every loop": (d: number) =>
      `${"{% for x in xs %}{{ u }}".repeat(d)}${"{% endfor %}".repeat(d)}`,
    "a new name used and set in every loop": (d: number) =>
      `${many(d, (i) => `{% for x in xs %}{{ u${i} }}{% set s${i} = 1 %}`)}${"{% endfor %}".repeat(d)}`,
    "one name set after every inner loop": (d: number) =>
      `${"{% for x in xs %}".repeat(d)}{% set t = 1 %}${"{% endfor %}{% set t = 1 %}".repeat(d - 1)}{% endfor %}`,
    "one name used, then set, in every loop": (d: number) =>
      `${"{% for x in xs %}{{ t }}{% set t = 1 %}".repeat(d)}${"{% endfor %}".repeat(d)}`,
    "one name set in the innermost loop, used in every loop": (d: number) =>
      `${"{% for x in xs %}{{ t }}".repeat(d)}{% set t = 1 %}${"{% endfor %}".repeat(d)}`,
    "one name used in every loop of a macro, set in the innermost": (d: number) =>
      `{% macro m() %}${"{% for x in xs %}{{ u }}".repeat(d)}{% set u = 1 %}${"{% endfor %}".repeat(d)}{% endmacro %}`,
    "one name used three times in every loop of a macro, set at every end": (d: number) =>
      `{% macro m() %}${"{% for x in xs %}{{ u }}{{ u }}{{ u }}".repeat(d)}${"{% set u = 1 %}{% endfor %}".repeat(d)}{% endmacro %}`,
    "outer names each set in a loop of their own": (d: number) =>
      `${many(d, (i) => `{% set o${i} = 0 %}`)}${many(d, (i) => `{% for x in xs %}{% set o${i} = 1 %}`)}${"{% endfor %}".repeat(d)}`,
  }).map(([shape, build]): [string, () => unknown, () => unknown] => [
    `the variables of loops nested 10 times as deep: ${shape}`,
    prepared(build(48), "", (a) => resolveVariables(a.ast, a.model)),
    prepared(build(480), "", (a) => resolveVariables(a.ast, a.model)),
  ]),
  [
    // Each name's group finds the open loop through the closed ones without walking them again.
    "the variables of many names used deep inside loops and again outside them, 10 times as deep",
    ...(
      [
        [48, 2000],
        [480, 20000],
      ] as const
    ).map(([d, n]) =>
      prepared(
        `${"{% for i in l %}".repeat(d)}${many(n, (k) => `{{ v${k} }}`)}${"{% endfor %}".repeat(d - 1)}${many(n, (k) => `{{ v${k} }}`)}{% endfor %}`,
        "",
        (a) => resolveVariables(a.ast, a.model),
      ),
    ),
  ] as [string, () => unknown, () => unknown],
  [
    // A set that reaches a loop leaves one variable there, not one more each time.
    "the variables of many sets of one name in one loop",
    ...([200, 2000].map((n) =>
      prepared(`{% for x in xs %}${"{% set u = 1 %}".repeat(n)}{% endfor %}`, "", (a) =>
        resolveVariables(a.ast, a.model),
      ),
    ) as [() => unknown, () => unknown]),
  ],
  [
    "the variables of a macro with many imports",
    ...([200, 2000].map((n) =>
      prepared(
        `{% macro m() %}${many(n, (i) => `{% import "t${i}" as t${i} %}{{ t${i}.x() }}`)}{% endmacro %}`,
        "",
        (a) => resolveVariables(a.ast, a.model),
      ),
    ) as [() => unknown, () => unknown]),
  ],
  [
    "quick fixes for many endblocks with the wrong name",
    ...([100, 1000].map((n) =>
      prepared(
        many(n, (i) => `{% block b${i} %}{% endblock c${i} %}\n`),
        "",
        FEATURES.codeActions,
      ),
    ) as [() => unknown, () => unknown]),
  ],
  ...Object.entries(SHAPES).map(([shape, build]): [string, () => unknown, () => unknown] => [
    `every feature on ${shape}`,
    prepared(build(100), "{{ ", everyFeature),
    prepared(build(1000), "{{ ", everyFeature),
  ]),
  [
    // Each loop's iterable is the variable of the loop around it.
    "every feature on loops nested 10 times as deep",
    ...([48, 480].map((d) =>
      prepared(
        `{% for node in roots %}${"{% for node in node.children %}{% set n = node %}".repeat(d)}{{ node }}${"{% endfor %}".repeat(d + 1)}`,
        "{{ ",
        everyFeature,
      ),
    ) as [() => unknown, () => unknown]),
  ],
  ...(
    [
      [
        "ifs nested in their first branch",
        (d: number) =>
          `${many(d, (i) => `{% if a %}{% set s${i} = 1 %}`)}${"{% else %}{% set t = 1 %}{% endif %}".repeat(d)}`,
      ],
      [
        "ifs nested in their else",
        (d: number) =>
          `${many(d, (i) => `{% if a %}{% set t = 1 %}{% else %}{% set s${i} = 1 %}`)}${"{% endif %}".repeat(d)}`,
      ],
    ] as const
  ).map(([shape, build]): [string, () => unknown, () => unknown] => [
    // Each branch's variables are put back after the largest one, else this is quadratic.
    `every feature on ${shape}, 10 times as deep`,
    prepared(build(48), "", everyFeature),
    prepared(build(480), "", everyFeature),
  ]),
  // The parser stops at 500 levels (E008), so these grow in depth from 48 to 480, and each
  // feature is measured on its own, since most of them walk the nesting.
  ...Object.entries({ ...FEATURES, locate: (a: Analysis, at: number) => locate(a.ast, at) })
    // The template names it lists are not nested, so it has nothing to grow with.
    .filter(([feature]) => feature !== "documentLinks")
    .map(([feature, run]): [string, () => unknown, () => unknown] => [
      `${feature} on tags nested 10 times as deep`,
      prepared(nested(48), "{{ ", run),
      prepared(nested(480), "{{ ", run),
    ]),
]

describe("feature time growth", () => {
  for (const [name, small, large] of CASES) {
    test(`${name}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const { ratio, summary } = await growth(name, small, large)
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }
})
