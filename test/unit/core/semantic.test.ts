import { describe, expect, test } from "bun:test"
import {
  type Analysis,
  analyze,
  ast,
  buildSpec,
  hover,
  localReferences,
  locate,
  scopeAt,
  semanticTokens,
  symbolAt,
} from "../../../src/core"
import { anyTemplate } from "../arbitraries/pebble"
import { fc } from "../property"

const spec = buildSpec({
  customFilters: [{ name: "money" }],
  customFunctions: [{ name: "route" }],
  customTests: [{ name: "fancy" }],
})
const externalVariables = new Set(["href", "w"])

const describeTokens = (text: string) =>
  semanticTokens(analyze(text), spec, { externalVariables }).map(
    (t) =>
      `${text.slice(t.start, t.start + t.length)}@${t.start}:${t.type}${t.modifiers.length ? `[${t.modifiers.join(",")}]` : ""}`,
  )

describe("semantic tokens", () => {
  // Pinned from the implementation that looked up the scope once per variable, so a faster
  // lookup cannot change what is highlighted.
  test("sets, loops, macro parameters and their shadowing", () => {
    expect(
      describeTokens(
        "{% set a = 1 %}{% macro m(p, q=p ~ a) %}{{ p }}{{ q }}{{ a }}{{ _context }}{% set a = p %}{{ a }}{% endmacro %}{% for a in a %}{{ a }}{{ loop.first }}{% set b = a %}{% else %}{{ a }}{{ b }}{{ loop }}{% endfor %}{{ b }}{% set a = a %}{% if a %}{% set c = 1 %}{{ c }}{% elseif c %}{{ c }}{% else %}{{ c }}{% endif %}{{ c }}",
      ),
    ).toEqual([
      "a@7:variable[declaration]",
      "m@24:macro[declaration]",
      "p@26:parameter[declaration]",
      "q@29:parameter[declaration]",
      "p@31:parameter",
      "p@43:parameter",
      "q@50:parameter",
      "a@82:variable[declaration]",
      "p@86:parameter",
      "a@93:variable",
      "a@118:variable[declaration]",
      "a@123:variable",
      "a@130:variable",
      "loop@137:variable[readonly]",
      "first@142:property[readonly]",
      "b@157:variable[declaration]",
      "a@161:variable",
      "a@178:variable",
      "a@225:variable[declaration]",
      "a@229:variable",
      "a@239:variable",
      "c@250:variable[declaration]",
      "c@261:variable",
      "c@317:variable",
    ])
  })

  test("imports, filters, tests, functions and outside variables", () => {
    expect(
      describeTokens(
        '{% import "a.peb" as f %}{% from "b.peb" import x, y as z %}{{ f.x(1) }}{{ x() }}{{ z() }}{{ y() }}{{ f }}{{ f.v }}{% filter upper | money | nope %}{{ v is even }}{{ v is fancy }}{{ v is nope }}{{ route("a") }}{{ max(v, w) }}{{ href }}{{ request }}{% endfilter %}',
      ),
    ).toEqual([
      "f@21:variable[declaration,readonly]",
      "x@48:macro",
      "y@51:macro",
      "z@56:macro[declaration]",
      "f@63:variable[readonly]",
      "x@65:macro",
      "x@75:macro",
      "z@84:macro",
      "f@102:variable[readonly]",
      "f@109:variable[readonly]",
      "upper@125:function[defaultLibrary]",
      "money@133:function",
      "nope@141:function",
      "even@156:function[defaultLibrary]",
      "fancy@171:function",
      "nope@187:function",
      "route@197:function",
      "max@213:function[defaultLibrary]",
      "w@220:variable[readonly]",
      "href@228:variable[readonly]",
      "request@238:variable[readonly]",
    ])
  })

  test("variables in interpolations, blocks, cache and embed", () => {
    expect(
      describeTokens(
        '{% set x = 1 %}{% set k = 2 %}{% block b %}{{ "a #{ x ~ [x, {k: k}] }" }}{{ x ? k : x.f[k] }}{% cache k %}{{ k | upper }}{% endcache %}{% embed "e.peb" with {p: x} %}{% block i %}{{ x }}{% endblock %}{% endembed %}{% endblock %}',
      ),
    ).toEqual([
      "x@7:variable[declaration]",
      "k@22:variable[declaration]",
      "x@52:variable",
      "x@57:variable",
      "k@61:variable",
      "k@64:variable",
      "x@76:variable",
      "k@80:variable",
      "x@84:variable",
      "k@88:variable",
      "k@102:variable",
      "k@109:variable",
      "upper@113:function[defaultLibrary]",
      "x@161:variable",
      "x@182:variable",
    ])
  })

  test("a loop over its own variable and tags that never close", () => {
    expect(
      describeTokens(
        "{% for x in x %}{{ x }}{% if x %}{{ y }}{% set y = x %}{{ y }}{% for y in y %}{{ y",
      ),
    ).toEqual([
      "x@7:variable[declaration]",
      "x@19:variable",
      "x@29:variable",
      // On the loop's next round, `y` is what the set after it wrote.
      "y@36:variable",
      "y@47:variable[declaration]",
      "x@51:variable",
      "y@58:variable",
      "y@69:variable[declaration]",
      "y@74:variable",
      "y@81:variable",
    ])
  })

  test("a set's own value refers to the variable before it, also for loop", () => {
    expect(describeTokens("{% for x in xs %}{% set loop = loop %}{{ loop }}{% endfor %}")).toEqual([
      "x@7:variable[declaration]",
      "loop@24:variable[declaration]",
      "loop@31:variable[readonly]",
      "loop@41:variable",
    ])
  })

  test("a macro parameter named _context is a parameter like any other", () => {
    // Pebble passes the context to a macro only through a parameter of that name.
    expect(describeTokens("{% macro m(_context) %}{{ _context }}{% endmacro %}")).toEqual([
      "m@9:macro[declaration]",
      "_context@11:parameter[declaration]",
      "_context@26:parameter",
    ])
  })

  test("a set in one branch, a call with named arguments and a set that hides a macro", () => {
    expect(
      describeTokens(
        "{% macro m(a) %}{% if a %}{% set b = a %}{% elseif b %}{{ b }}{% endif %}{{ b }}{% endmacro %}{{ a }}{{ m(a=b) }}{% set m = 1 %}{{ m }}",
      ),
    ).toEqual([
      "m@9:macro[declaration]",
      "a@11:parameter[declaration]",
      "a@22:parameter",
      "b@33:variable[declaration]",
      "a@37:parameter",
      "b@76:variable",
      "m@104:macro",
      "m@120:variable[declaration]",
      "m@131:variable",
    ])
  })
})

/**
 * Pieces of templates that declare and use the same few names, so that sets, loops, macro
 * parameters and imports shadow each other often. Joined at random they are often broken.
 */
const SCOPE_PIECES = [
  ...["{% set a = b %}", "{% set b = a %}", "{% set loop = a %}", "{% set a %}"],
  ...["{% set a = a %}", "{% set loop = loop %}"],
  ...["{% for a in b %}", "{% for b in a %}", "{% for a in a %}", "{% else %}", "{% endfor %}"],
  ...["{% if a %}", "{% elseif b %}", "{% elseif loop %}", "{% endif %}"],
  ...["{% macro m(a, b=a) %}", "{% macro n(b) %}", "{% endmacro %}"],
  ...["{% block x %}", "{% endblock %}", "{% filter upper(a) %}", "{% endfilter %}"],
  ...["{% cache b %}", "{% endcache %}", '{% embed "e" with {k: a} %}', "{% endembed %}"],
  ...['{% import "t" as a %}', '{% from "t" import m as b %}'],
  ...["{{ a }}", "{{ b }}", "{{ loop.index }}", "{{ _context }}", "{{ m(a=b) }}", '{{ "#{a}" }}'],
  ...["{{ a.b(a) }}", "{{ a | upper(b) }}", "{{ a is even }}"],
  ...["{{", "}}", "{%", "%}", " a ", " b ", "x", "\n"],
]
const scopeTemplate = fc
  .array(fc.constantFrom(...SCOPE_PIECES), { maxLength: 30 })
  .map((pieces) => pieces.join(""))
const someTemplate = fc.oneof({ arbitrary: scopeTemplate, weight: 3 }, anyTemplate)

/** Every variable expression in the template, with or without the names of called functions. */
function variables(analysis: Analysis, withCallees = false): ast.VariableExpr[] {
  const out: ast.VariableExpr[] = []
  ast.walk(analysis.ast.body, (node) => {
    for (const expr of ast.nodeExpressions(node))
      ast.walkExpr(expr, (e, parent) => {
        if (e.type !== "Variable") return
        if (withCallees || !(parent?.type === "Call" && parent.callee === e)) out.push(e)
      })
  })
  return out
}

describe("variables are resolved as scopeAt resolves them", () => {
  test("each variable is highlighted from the scope at its own offset", () => {
    fc.assert(
      fc.property(someTemplate, (text) => {
        const analysis = analyze(text)
        const sorted = variables(analysis).sort((a, b) => a.range.start - b.range.start)
        const expected = sorted.flatMap((e) => {
          const v = scopeAt(analysis.ast, analysis.model, e.range.start).variables.find(
            (x) => x.name === e.name,
          )
          if (!v)
            return spec.globalVariables.includes(e.name)
              ? [`${e.range.start}:variable[readonly]`]
              : []
          const readonly = v.kind === "loop" || v.kind === "context" || v.kind === "import-alias"
          const type = v.kind === "macro-parameter" ? "parameter" : "variable"
          return [`${e.range.start}:${type}${readonly ? "[readonly]" : ""}`]
        })
        const actual = semanticTokens(analysis, spec)
          .filter(
            (t) =>
              (t.type === "variable" || t.type === "parameter") &&
              !t.modifiers.includes("declaration"),
          )
          .map(
            (t) => `${t.start}:${t.type}${t.modifiers.length ? `[${t.modifiers.join(",")}]` : ""}`,
          )
        expect(actual).toEqual(expected)
      }),
    )
  })

  test("references to a variable are the uses that scopeAt resolves to the same variable", () => {
    // A variable is known by the first place it is introduced or set, which every walk that
    // gets that far sees first.
    const identity = (analysis: Analysis, offset: number, name: string) =>
      scopeAt(analysis.ast, analysis.model, offset).variables.find((x) => x.name === name)?.binding
        ?.sites[0]?.start
    fc.assert(
      fc.property(someTemplate, (text) => {
        const analysis = analyze(text)
        for (const e of variables(analysis)) {
          const symbol = symbolAt(analysis, e.range.start)
          if (symbol?.kind !== "variable") continue
          const variable = identity(analysis, e.range.start, e.name)
          const uses = variables(analysis, true)
            .filter((u) => u.name === symbol.name)
            .filter((u) => identity(analysis, u.range.start, u.name) === variable)
            .map((u) => u.range)
            .sort((a, b) => a.start - b.start)
          const found = localReferences(analysis, symbol)
          expect(found).toContainEqual(symbol.definition)
          expect(found.filter((r) => uses.some((u) => u.start === r.start))).toEqual(uses)
          // The rest are the places the variable is introduced or set.
          for (const r of found.filter((r) => !uses.some((u) => u.start === r.start)))
            expect(text.slice(r.start, r.end)).toBe(symbol.name)
        }
      }),
    )
  })
})

describe("locate", () => {
  test("the parents are the statements around the innermost node at the offset", () => {
    fc.assert(
      fc.property(someTemplate, fc.nat(), (text, n) => {
        const analysis = analyze(text)
        const offset = n % (text.length + 1)
        // Copying the parents at every node that contains the offset, as locate used to.
        let expected: ast.Statement[] = []
        ast.walk(analysis.ast.body, (node, parents) => {
          if (offset < node.range.start || offset > node.range.end) return
          if (node.type === "Text" || node.type === "Comment") return
          expected = [...parents]
        })
        const actual = locate(analysis.ast, offset).parents
        expect(actual.length).toBe(expected.length)
        expect(actual.every((p, i) => p === expected[i])).toBe(true)
      }),
    )
  })
})

describe("scope details", () => {
  test("references to a set include the set that reads it into itself", () => {
    const analysis = analyze("{% set a = 1 %}{% set a = a %}")
    const symbol = symbolAt(analysis, 7)
    if (!symbol) throw new Error("no symbol")
    // Both sets are one variable: the second one changes the first.
    expect(localReferences(analysis, symbol)).toEqual([
      { start: 7, end: 8 },
      { start: 22, end: 23 },
      { start: 26, end: 27 },
    ])
  })

  test("hover on an import alias says where its macros come from", () => {
    expect(hover(analyze("{% import n as f %}{{ f }}"), 22, spec)?.markdown).toBe(
      "`f`\n\nMacro namespace from `{% import %}` (line 1)\n\nmacros from template",
    )
  })

  test("loop is introduced by the for tag's name", () => {
    const analysis = analyze("{% for x in xs %}{{ loop.index }}{% endfor %}")
    expect(
      scopeAt(analysis.ast, analysis.model, 21).variables.map(({ name, kind, range, detail }) => ({
        name,
        kind,
        range,
        detail,
      })),
    ).toEqual([
      { name: "_context", kind: "context", range: undefined, detail: "the template's context" },
      { name: "x", kind: "loop-variable", range: { start: 7, end: 8 }, detail: undefined },
      {
        name: "loop",
        kind: "loop",
        range: { start: 3, end: 6 },
        detail: "loop.index, loop.length, loop.first, loop.last, loop.revindex",
      },
    ])
  })
})
