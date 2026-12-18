import { describe, expect, test } from "bun:test"
import {
  analyze,
  type ast,
  binaryOperators,
  buildSpec,
  completions,
  diagnostics,
  documentSymbols,
  foldingRanges,
  hover,
  locate,
  type OperatorSpec,
  parse,
  semanticTokens,
} from "../../../src/core"
import { anyTemplate, mergeText, validTemplate } from "../arbitraries/pebble"
import { fc } from "../property"
import { checkHalfTyped, checkParse } from "./invariants"

const spec = buildSpec()

describe("parser properties", () => {
  test("a valid template parses without diagnostics into the nodes it was built from", () => {
    fc.assert(
      fc.property(validTemplate, (t) => {
        const result = parse(t.src, { customTags: ["mytag"] })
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

  test("binary operators group by the precedence table, left to right", () => {
    const operators = binaryOperators.filter((o) => o.type === "binary")
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...operators), { minLength: 1, maxLength: 6 }),
        (ops) => {
          const text = `{{ v0${ops.map((o, i) => ` ${o.name} v${i + 1}`).join("")} }}`
          // Shunting-yard over the same table: a different algorithm from the parser's.
          const out = ["v0"]
          const stack: OperatorSpec[] = []
          const reduce = () => {
            const op = stack.pop() as OperatorSpec
            const right = out.pop()
            const left = out.pop()
            out.push(`(${left} ${op.name} ${right})`)
          }
          ops.forEach((o, i) => {
            while (stack.length > 0 && (stack.at(-1) as OperatorSpec).precedence >= o.precedence)
              reduce()
            stack.push(o)
            out.push(`v${i + 1}`)
          })
          while (stack.length > 0) reduce()
          const show = (e: ast.Expr): string =>
            e.type === "Binary"
              ? `(${show(e.left)} ${e.operator} ${show(e.right)})`
              : e.type === "Variable"
                ? e.name
                : `<${e.type}>`
          const print = parse(text).ast.body[0] as ast.PrintNode
          expect(show(print.expr as ast.Expr)).toBe(out[0])
        },
      ),
    )
  })
})

/** The tags that start at or after `from`, with their offsets from there. */
const shape = (nodes: ast.Node[], from: number) =>
  nodes
    .filter((n) => n.type !== "Text" && n.range.start >= from)
    .map((n) => `${n.type} ${n.range.start - from}-${n.range.end - from}`)

describe("unterminated strings", () => {
  const CUSTOM = { customTags: ["mytag"] }
  const letters = fc.constantFrom(..."abcxyz".split(""))
  /**
   * The inside of a string that never closes. It starts with a letter, so a later string
   * can't read the rest of the tag as valid text after a closing quote.
   */
  const content = (otherClose: string) =>
    fc
      .tuple(
        letters,
        fc.string({
          unit: fc.constantFrom(
            ...("abc xyz-+.,:;!?æøå😀".match(/./gu) ?? []),
            " #{ x } ",
            otherClose,
          ),
          maxLength: 8,
        }),
      )
      .map(([a, rest]) => a + rest)
  /** A tag whose string never closes, and the delimiter (with its trim marker) it must end at. */
  const unterminated = (q: string) =>
    fc.oneof(
      fc
        .tuple(content(" %} "), fc.constantFrom("}}", "-}}"), fc.constantFrom("", " #{ $ }"))
        .map(([c, close, after]) => ({ src: `{{ ${q}${c} ${close}${after}`, close })),
      fc
        .tuple(content(" %} "), fc.constantFrom("}}", "-}}"))
        .map(([c, close]) => ({ src: `<p>{{- ${q}${c} ${close}</p>`, close })),
      fc
        .tuple(content(" }} "), fc.constantFrom("%}", "-%}"))
        .map(([c, close]) => ({ src: `{% set x = ${q}${c} ${close}`, close })),
    )
  const separator = fc.constantFrom("", "\n", "\r\n", "\r", " ")
  /** Text after the tag that closes the string, followed by something that can't follow it. */
  const decoy = (q: string) => fc.constantFrom("", `<a class=${q}x${q}>`)
  /** Several such tags in a row, all with the same kind of quote, maybe after a custom tag. */
  const heads = fc.constantFrom('"', "'").chain((q) =>
    fc
      .tuple(
        fc.constantFrom("", `{% mytag ${q}q%}${q} foo %}`),
        fc.array(fc.tuple(unterminated(q), separator, decoy(q)), { minLength: 1, maxLength: 4 }),
      )
      .map(([custom, tags]) => ({
        quote: q,
        src: custom + tags.map(([t, sep, d]) => t.src + sep + d).join(""),
        closes: tags.map(([t]) => t.close),
      })),
  )

  test("strings that never close end at their close delimiter and leave later tags alone", () => {
    fc.assert(
      fc.property(heads, separator, validTemplate, (head, sep, t) => {
        fc.pre(!t.src.includes(head.quote))
        const before = head.src + sep
        const text = before + t.src
        const after = parse(text, CUSTOM)
        checkParse(text, after)
        expect(shape(after.ast.body, before.length)).toEqual(
          shape(parse(t.src, CUSTOM).ast.body, 0),
        )
        expect(after.diagnostics.map((d) => d.code)).toEqual(head.closes.map(() => "E001"))
        // Each cut string is followed by its delimiter, trim marker included.
        const closes = after.tokens.flatMap((tok, i) =>
          tok.kind === "string" && tok.unterminated ? [after.tokens[i + 1]?.value] : [],
        )
        expect(closes).toEqual(head.closes)
      }),
    )
  })

  test("a string closed by a later quote stays in bounds", () => {
    fc.assert(
      fc.property(heads, separator, anyTemplate, (head, sep, rest) => {
        const text = head.src + sep + rest
        // The text may well be valid: in `{{ " }}{% import "}}" %}` the string is ` }}{% import `.
        checkParse(text, parse(text, CUSTOM))
      }),
    )
  })
})

/** Attribute values as real templates have them, in either kind of quote. */
const attributeValue = fc.constantFrom(
  "/x",
  "/a/b.html",
  "/",
  ".",
  "?page=2",
  "#top",
  "https://example.com/p?a=1&b=2",
  "/search?q=x&amp;page=2",
  "x-y z",
  "main",
  "",
  "42",
  "-1",
  "color: red; margin: 0",
  "$count = $count + 1",
  "@click",
  "a > b",
  "{{ url }}",
  "/u/{{ user.id }}",
  "{{ a }} {{ b }}",
)
const attribute = fc
  .tuple(
    fc.constantFrom("href", "class", "id", "style", "src", "alt", "action", "title", "value"),
    fc.constantFrom("", "data-", "data-on-"),
    attributeValue,
    fc.constantFrom('"', '"', "'"),
  )
  .map(([n, prefix, v, q]) => `${prefix}${n}=${q}${v}${q}`)
const element = fc
  .tuple(
    fc.constantFrom("a", "div", "p", "img", "input", "button", "span"),
    fc.array(attribute, { maxLength: 3 }),
    fc.boolean(),
  )
  .map(([n, attrs, close]) => `<${[n, ...attrs].join(" ")}>${close ? `</${n}>` : ""}`)
const htmlText = fc.constantFrom(
  "Hello",
  "Don't stop",
  "it's",
  "5 > 3",
  "a/b",
  "\n",
  "\n  ",
  '"quoted"',
  "'quoted'",
  "{{ user.name }}",
  "{{ 'x' }}",
  '{{ "y" | upper }}',
  "{% if a %}x{% endif %}",
  "<style>a { color: #b00020; }</style>",
)
const html = fc.array(fc.oneof(element, htmlText), { maxLength: 6 }).map((parts) => parts.join(""))

describe("unterminated strings before HTML", () => {
  const head = fc.constantFrom(
    '<p>{{ "abc }}',
    "<p>{{ 'abc }}",
    '{{- "abc -}}',
    '{{ user.name | default("n/a }}',
    '{% include "x %}',
    "{% include 'x %}",
    '{% set label = "x %}',
  )

  test("the tags after the delimiter keep their structure", () => {
    fc.assert(
      fc.property(head, html, html, html, (h, a, b, c) => {
        const rest = `${a}{% block b %}${b}{% endblock %}${c}`
        const text = h + rest
        const r = parse(text)
        checkParse(text, r)
        expect(r.diagnostics.filter((d) => d.start >= h.length)).toEqual([])
        expect(r.diagnostics.map((d) => d.code)).toContain("E001")
        expect(shape(r.ast.body, h.length)).toEqual(shape(parse(rest).ast.body, 0))
      }),
    )
  })
})

describe("half-typed tags in HTML templates", () => {
  /**
   * A realistic template as a list of pieces, so that a fragment can be inserted between any two:
   * HTML, prints, comments, valid strings that contain delimiters, and nested blocks.
   */
  const { pieces } = fc.letrec<{ pieces: string[] }>((tie) => {
    const inner = tie("pieces")
    const wrap = (open: string, close: string) => inner.map((p) => [open, ...p, close])
    return {
      pieces: fc
        .array(
          fc.oneof(
            { depthSize: "small", maxDepth: 3, depthIdentifier: "pieces" },
            element.map((e) => [e]),
            htmlText.map((t) => [t]),
            fc
              .constantFrom(
                "{{ user.name | upper }}",
                '{{ "a }} b" ~ x }}',
                "{{ ['{{ a }}', '{% b %}'] | join }}",
                '{% set title = "Hi {{name}}" %}',
                '{% include "footer.peb" with {"k": 1} %}',
                "{# a note with {{ x }} #}",
                '{% mytag "q %}" foo %}',
                "\n",
              )
              .map((t) => [t]),
            wrap("{% if a %}", "{% endif %}"),
            wrap("{% for i in items %}", "{% endfor %}"),
            fc.nat(99).chain((n) => wrap(`{% block b${n} %}`, "{% endblock %}")),
            wrap("{% macro m(x) %}", "{% endmacro %}"),
          ),
          { maxLength: 5 },
        )
        .map((parts) => parts.flat()),
    }
  })
  const fragment = fc.constantFrom(
    "{{",
    "{{ ",
    "{%",
    "{%- ",
    "{{ x.",
    "{{ x | ",
    '{{ f("',
    "{{ f('",
    '{{ user.email | lower | default("',
    '{{ "',
    "{% if a",
    '{% include "x',
    "{% for i in",
    "{% endif",
    "{% block c",
    "{% set x = {",
    '{{ "Hei #{',
    '{{ "Hei #',
    "{% set x ",
    '{% import "f.peb" as ',
  )

  test("diagnostics stay near the edit and the tags after it keep their structure", () => {
    fc.assert(
      fc.property(pieces, fc.nat(), fragment, (parts, at, f) => {
        const template = parts.join("")
        fc.pre(parse(template, { customTags: ["mytag"] }).diagnostics.length === 0)
        const offset = parts.slice(0, at % (parts.length + 1)).join("").length
        checkHalfTyped(template, offset, f)
      }),
    )
  })
})

/** Ways to nest one construct inside itself: `open` before the innermost `x`, `close` after. */
const NESTINGS = [
  { open: "(", close: ")" },
  { open: "[", close: "]" },
  { open: '{"k": ', close: "}" },
  { open: "f(", close: ")" },
  { open: "a.b(", close: ")" },
  { open: "a[", close: "]" },
  { open: "not ", close: "" },
  { open: "-", close: "" },
  { open: "a ? b : ", close: "" },
  { open: '"#{', close: '}"' },
  // Left-nested chains: the parser loops, but the AST still grows one level per step.
  { open: "", close: " ~ a" },
  { open: "", close: " | upper" },
  { open: "", close: ".b" },
  { open: "", close: "[0]" },
  { open: "", close: " is defined" },
].map((n) => ({ ...n, wrap: (s: string) => `{{ ${s} }}`, valid: true }))

const TAG_NESTINGS = [
  { open: "{ ", close: "", wrap: (s: string) => `{{ ${s}`, valid: false },
  { open: "{% if a %}", close: "{% endif %}", wrap: (s: string) => s, valid: true },
  { open: "{% for i in a %}", close: "{% endfor %}", wrap: (s: string) => s, valid: true },
  { open: "{% block b %}", close: "{% endblock %}", wrap: (s: string) => s, valid: true },
  { open: "{% macro m() %}", close: "{% endmacro %}", wrap: (s: string) => s, valid: true },
]

/** Parses the text and runs the features that walk the whole AST; none may throw. */
function analyzeDeep(text: string) {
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
  return a.syntaxDiagnostics.map((d) => d.code)
}

/**
 * The nestings, with chains in parentheses so that any order is valid: `x is defined.b` is not.
 * Every level costs at least one unit of depth, and none more than three.
 */
const MIXABLE = NESTINGS.map((n) => (n.open === "" ? { ...n, open: "(", close: `)${n.close}` } : n))

const SURELY_ALLOWED = 150
const SURELY_TOO_DEEP = 600

describe("deep nesting", () => {
  for (const n of [...NESTINGS, ...TAG_NESTINGS]) {
    test(`${JSON.stringify(n.open || n.close)}: no depth throws, and too deep gives E008`, () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.constantFrom(0, 1, SURELY_ALLOWED, SURELY_TOO_DEEP, 3000),
            fc.integer({ min: 0, max: 3000 }),
          ),
          fc.boolean(),
          (depth, closed) => {
            const codes = analyzeDeep(
              n.wrap(`${n.open.repeat(depth)}x${closed ? n.close.repeat(depth) : ""}`),
            )
            if (closed && depth >= SURELY_TOO_DEEP) expect(codes).toContain("E008")
            if (closed && n.valid && depth <= SURELY_ALLOWED) expect(codes).toEqual([])
          },
        ),
        { numRuns: 12 },
      )
    })
  }

  test("mixed nesting counts every level, also across string interpolations", () => {
    fc.assert(
      // `size: "max"`: without it fast-check never makes an array longer than about 10.
      fc.property(
        fc.array(fc.constantFrom(...MIXABLE), { maxLength: 900, size: "max" }),
        (levels) => {
          const opens = levels.map((n) => n.open).join("")
          const closes = levels
            .map((n) => n.close)
            .reverse()
            .join("")
          const codes = analyzeDeep(`{{ ${opens}x${closes} }}`)
          if (levels.length >= SURELY_TOO_DEEP) expect(codes).toContain("E008")
          if (levels.length <= SURELY_ALLOWED) expect(codes).toEqual([])
        },
      ),
      { numRuns: 30 },
    )
  })

  test("the limit is exactly 500 levels", () => {
    const parens = (n: number) => `{{ ${"(".repeat(n)}x${")".repeat(n)} }}`
    // The print's own expression is the first level.
    expect(parse(parens(499)).diagnostics).toEqual([])
    expect(parse(parens(500)).diagnostics.map((d) => d.code)).toEqual(["E008"])
    const ifs = (n: number) => `${"{% if a %}".repeat(n)}x${"{% endif %}".repeat(n)}`
    expect(parse(ifs(500)).diagnostics).toEqual([])
    expect(parse(ifs(501)).diagnostics.map((d) => d.code)).toContain("E008")
  })
})
