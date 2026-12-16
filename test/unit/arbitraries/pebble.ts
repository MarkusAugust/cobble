import { filters, tests, wordOperators } from "../../../src/core/spec"
import { fc } from "../property"

// ----- characters -----

const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))
export const LINE_BREAKS = ["\n", "\r\n", "\r"]
/** Characters outside the Basic Multilingual Plane: two UTF-16 code units each. */
export const ASTRAL = ["😀", "𝒳", "🇳🇴", "👩‍💻"]
const NORDIC = ["æ", "ø", "å", "Æ", "Ø", "Å"]
/** A base letter followed by a combining mark. */
const COMBINING = ["é", "å"]

/** One character of text: mostly ASCII, sometimes a line break, an astral, Nordic or combining one. */
function unit(exclude: string): fc.Arbitrary<string> {
  return fc.oneof(
    { arbitrary: fc.constantFrom(...ASCII.filter((c) => !exclude.includes(c))), weight: 12 },
    { arbitrary: fc.constantFrom(...LINE_BREAKS, "\t"), weight: 2 },
    { arbitrary: fc.constantFrom(...ASTRAL), weight: 1 },
    { arbitrary: fc.constantFrom(...NORDIC), weight: 1 },
    { arbitrary: fc.constantFrom(...COMBINING), weight: 1 },
  )
}

const chars = (exclude: string, minLength: number, maxLength: number) =>
  fc.string({ unit: unit(exclude), minLength, maxLength })

/** Template text between tags. Without `{` it can never start a delimiter. */
const text = chars("{", 1, 12)
/**
 * The inside of a string literal, including escapes and the close delimiters of both kinds of
 * tag, which a valid string may contain. Without `{`, it can't start an interpolation.
 */
const stringContent = fc.string({
  unit: fc.oneof(
    { arbitrary: unit("\"'\\#{}%"), weight: 8 },
    { arbitrary: fc.constantFrom("}}", "%}", "-}}", '\\"', "\\'", "\\\\", "#", "}"), weight: 2 },
  ),
  maxLength: 8,
})
const commentContent = chars("#", 0, 10)
const verbatimContent = fc
  .array(fc.oneof(chars("{", 1, 4), fc.constantFrom("{{ x }}", "{% if a %}", "{# c #}", "{")), {
    maxLength: 4,
  })
  .map((parts) => parts.join(""))

/** Whitespace between tokens inside a tag. */
const ws = fc.constantFrom(" ", "  ", "\t", ...LINE_BREAKS)

// ----- names -----

const RESERVED = new Set([
  ...wordOperators,
  ...["true", "TRUE", "false", "FALSE", "null", "NULL", "none", "NONE"],
  ...["in", "with", "as", "import"],
])

export const name = fc
  .oneof(
    { arbitrary: fc.stringMatching(/^[a-z_][a-z0-9_]{0,5}$/), weight: 8 },
    { arbitrary: fc.constantFrom("æble", "øl", "år", "𝒳", "名前"), weight: 1 },
  )
  .filter((n) => !RESERVED.has(n))

const filterName = fc.constantFrom(...filters.map((f) => f.name))
const testName = fc.constantFrom(...tests.map((t) => t.name))
const BINARY = ["or", "and", "contains", "==", "equals", "!=", ">", "<", ">=", "<=", "+", "-"]
const binaryOperator = fc.constantFrom(...BINARY, "*", "/", "%", "~", "..")

// ----- expressions -----

const stringLiteral = fc.oneof(
  stringContent.map((s) => `"${s}"`),
  stringContent.map((s) => `'${s}'`),
)

const atom = fc.oneof(
  { arbitrary: name, weight: 4 },
  { arbitrary: fc.nat(100000).map(String), weight: 2 },
  { arbitrary: fc.nat(1000).map((n) => `${n}L`), weight: 1 },
  { arbitrary: fc.tuple(fc.nat(99), fc.nat(99)).map(([a, b]) => `${a}.${b}`), weight: 1 },
  { arbitrary: stringLiteral, weight: 3 },
  { arbitrary: fc.constantFrom("true", "false", "null", "none", "TRUE"), weight: 1 },
)

/**
 * A valid Pebble expression. Every operand of an operator is in parentheses, so the text is
 * valid whatever the precedences are.
 */
export const { expr } = fc.letrec<{ expr: string }>((tie) => {
  const e = tie("expr")
  const args = fc
    .tuple(fc.array(e, { maxLength: 2 }), fc.array(fc.tuple(name, e), { maxLength: 2 }))
    .map(([positional, named]) =>
      [...positional, ...named.map(([n, v]) => `${n} = ${v}`)].join(", "),
    )
  return {
    expr: fc.oneof(
      { maxDepth: 3, depthIdentifier: "expr" },
      atom,
      fc.tuple(e, ws, binaryOperator, ws, e).map(([l, a, op, b, r]) => `(${l})${a}${op}${b}(${r})`),
      fc.tuple(fc.constantFrom("not ", "-", "+"), e).map(([op, x]) => `${op}(${x})`),
      fc.tuple(e, name).map(([x, n]) => `(${x}).${n}`),
      fc.tuple(e, name, args).map(([x, n, a]) => `(${x}).${n}(${a})`),
      fc.tuple(name, args).map(([n, a]) => `${n}(${a})`),
      fc.tuple(e, e).map(([x, i]) => `(${x})[${i}]`),
      fc
        .tuple(e, filterName, fc.option(args))
        .map(([x, f, a]) => `(${x}) | ${f}${a === null ? "" : `(${a})`}`),
      fc
        .tuple(e, fc.option(ws), testName)
        .map(([x, not, t]) => `(${x}) is${not === null ? "" : `${not}not`} ${t}`),
      fc.tuple(e, e, e).map(([c, a, b]) => `(${c}) ? (${a}) : (${b})`),
      fc.array(e, { maxLength: 3 }).map((items) => `[${items.join(", ")}]`),
      fc
        .array(fc.tuple(stringLiteral, e), { maxLength: 3 })
        .map((entries) => `{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}`),
      fc
        .tuple(stringContent, e, stringContent)
        .map(([before, x, after]) => `"${before}#{ ${x} }${after}"`),
    ),
  }
})

// ----- template nodes -----

/** Generated source plus the AST node type the parser should produce for it. */
export interface GeneratedNode {
  src: string
  type: string
}

const open = fc.constantFrom("{%", "{%-")
const close = fc.constantFrom("%}", "-%}")

/** `{% <inside> %}` with random trim markers and whitespace. */
const tag = (inside: fc.Arbitrary<string>) =>
  fc.tuple(open, ws, inside, ws, close).map(([o, a, x, b, c]) => `${o}${a}${x}${b}${c}`)

const node = (src: fc.Arbitrary<string>, type: string) =>
  src.map((s): GeneratedNode => ({ src: s, type }))

const joinBody = (nodes: GeneratedNode[]) => nodes.map((n) => n.src).join("")

export const { body } = fc.letrec<{ body: GeneratedNode[]; node: GeneratedNode }>((tie) => {
  const b = tie("body").map(joinBody)
  const block = (head: fc.Arbitrary<string>, inner: fc.Arbitrary<string>, end: string) =>
    fc.tuple(tag(head), inner, tag(fc.constant(end))).map(([h, x, e]) => `${h}${x}${e}`)
  const blockTag = fc
    .tuple(name, b, fc.boolean())
    .chain(([n, x, named]) =>
      block(fc.constant(`block ${n}`), fc.constant(x), named ? `endblock ${n}` : "endblock"),
    )
  const embedBody = fc
    .array(
      fc.oneof(
        blockTag,
        fc.constantFrom(" ", "\n", "\r\n"),
        commentContent.map((c) => `{#${c}#}`),
      ),
      {
        maxLength: 3,
      },
    )
    .map((parts) => parts.join(""))
  return {
    body: fc.array(tie("node"), { maxLength: 4 }),
    node: fc.oneof(
      { maxDepth: 2, depthIdentifier: "node" },
      node(text, "Text"),
      node(
        fc
          .tuple(fc.constantFrom("{{", "{{-"), ws, expr, ws, fc.constantFrom("}}", "-}}"))
          .map(([o, a, x, c, z]) => `${o}${a}${x}${c}${z}`),
        "Print",
      ),
      node(
        commentContent.map((c) => `{#${c}#}`),
        "Comment",
      ),
      node(
        fc
          .tuple(
            tag(expr.map((x) => `if ${x}`)),
            b,
            fc.array(fc.tuple(tag(expr.map((x) => `elseif ${x}`)), b), { maxLength: 2 }),
            fc.option(fc.tuple(tag(fc.constant("else")), b)),
            tag(fc.constant("endif")),
          )
          .map(
            ([h, x, elseifs, otherwise, e]) =>
              `${h}${x}${elseifs.map(([t, y]) => t + y).join("")}${otherwise ? otherwise.join("") : ""}${e}`,
          ),
        "If",
      ),
      node(
        fc
          .tuple(
            tag(fc.tuple(name, expr).map(([n, x]) => `for ${n} in ${x}`)),
            b,
            fc.option(fc.tuple(tag(fc.constant("else")), b)),
            tag(fc.constant("endfor")),
          )
          .map(([h, x, otherwise, e]) => `${h}${x}${otherwise ? otherwise.join("") : ""}${e}`),
        "For",
      ),
      node(blockTag, "Block"),
      node(
        block(
          fc
            .tuple(name, fc.array(fc.tuple(name, fc.option(expr)), { maxLength: 3 }))
            .map(
              ([n, params]) =>
                `macro ${n}(${params.map(([p, d]) => (d === null ? p : `${p} = ${d}`)).join(", ")})`,
            ),
          b,
          "endmacro",
        ),
        "Macro",
      ),
      node(tag(fc.tuple(name, expr).map(([n, x]) => `set ${n} = ${x}`)), "Set"),
      node(
        block(
          fc
            .array(filterName, { minLength: 1, maxLength: 3 })
            .map((fs) => `filter ${fs.join(" | ")}`),
          b,
          "endfilter",
        ),
        "FilterBlock",
      ),
      node(
        block(
          fc.option(stringLiteral).map((s) => (s === null ? "autoescape" : `autoescape ${s}`)),
          b,
          "endautoescape",
        ),
        "Autoescape",
      ),
      node(
        block(
          expr.map((x) => `cache ${x}`),
          b,
          "endcache",
        ),
        "Cache",
      ),
      node(block(fc.constant("parallel"), b, "endparallel"), "Parallel"),
      node(
        fc
          .tuple(open, ws, ws, close, verbatimContent, open, ws, ws, close)
          .map(
            ([o, a, b2, c, x, o2, a2, b3, c2]) =>
              `${o}${a}verbatim${b2}${c}${x}${o2}${a2}endverbatim${b3}${c2}`,
          ),
        "Verbatim",
      ),
      node(tag(stringLiteral.map((s) => `extends ${s}`)), "Extends"),
      node(
        tag(
          fc
            .tuple(stringLiteral, fc.option(expr))
            .map(([s, w]) => (w === null ? `include ${s}` : `include ${s} with ${w}`)),
        ),
        "Include",
      ),
      node(
        tag(
          fc
            .tuple(stringLiteral, fc.option(name))
            .map(([s, a]) => (a === null ? `import ${s}` : `import ${s} as ${a}`)),
        ),
        "Import",
      ),
      node(
        tag(
          fc
            .tuple(
              stringLiteral,
              fc.array(fc.tuple(name, fc.option(name)), { minLength: 1, maxLength: 3 }),
            )
            .map(
              ([s, names]) =>
                `from ${s} import ${names.map(([n, a]) => (a === null ? n : `${n} as ${a}`)).join(", ")}`,
            ),
        ),
        "From",
      ),
      node(
        block(
          stringLiteral.map((s) => `embed ${s}`),
          embedBody,
          "endembed",
        ),
        "Embed",
      ),
      node(tag(fc.constant("flush")), "Flush"),
      // A custom tag (declared as `mytag` by the tests) may take a string and then any word.
      node(tag(fc.tuple(stringLiteral, name).map(([str, n]) => `mytag ${str} ${n}`)), "Unknown"),
    ),
  }
})

/** A valid template, with the node types its top level should parse to. */
export const validTemplate = body.map((nodes) => ({
  src: joinBody(nodes),
  types: mergeText(nodes.map((n) => n.type)),
}))

/** Adjacent text nodes in the source become one Text node in the AST. */
export function mergeText(types: string[]): string[] {
  return types.filter((t, i) => t !== "Text" || types[i - 1] !== "Text")
}

// ----- invalid input -----

const SOUP = [
  ...["{{", "}}", "{%", "%}", "{#", "#}", "-", " ", "\n", "\r\n", "\r", "\t"],
  ...["if", "elseif", "else", "endif", "for", "in", "endfor", "block", "endblock"],
  ...["macro", "endmacro", "verbatim", "endverbatim", "set", "embed", "endembed", "flush"],
  ...["=", "|", "upper", "(", ")", "[", "]", "{", "}", ",", ":", "?", ".", '"', "'", "#{", "\\"],
  ...["is", "not", "and", "..", "~", "a", "b", "1", "2.5", "3L", "<div>", "</div>", "$", "@"],
  ...ASTRAL,
  ...NORDIC,
  ...COMBINING,
]

/** Random pieces of Pebble and HTML syntax, almost always invalid. */
export const soup = fc
  .array(fc.constantFrom(...SOUP), { maxLength: 60, size: "max" })
  .map((pieces) => pieces.join(""))

/**
 * A valid template with one random cut-and-insert, made at code point boundaries so the input
 * itself never holds a lone surrogate.
 */
export const mutatedTemplate = fc
  .tuple(validTemplate, fc.nat(), fc.nat(8), fc.constantFrom("", ...SOUP))
  .map(([t, at, length, insert]) => {
    const points = Array.from(t.src)
    const start = points.length === 0 ? 0 : at % (points.length + 1)
    points.splice(start, length, insert)
    return points.join("")
  })

/** The start of a valid template, cut at a code point: almost always in the middle of a tag. */
export const truncatedTemplate = fc.tuple(validTemplate, fc.nat()).map(([t, at]) => {
  const points = Array.from(t.src)
  return points.slice(0, at % (points.length + 1)).join("")
})

/** Any template text: valid, almost valid or random. */
export const anyTemplate = fc.oneof(
  validTemplate.map((t) => t.src),
  mutatedTemplate,
  truncatedTemplate,
  soup,
)
