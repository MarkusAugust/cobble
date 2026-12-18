import { describe, expect, test } from "bun:test"
import {
  analyze,
  buildSpec,
  codeActions,
  diagnostics,
  documentSymbols,
  localReferences,
  locate,
  scopeAt,
  semanticTokens,
  symbolAt,
} from "../../../src/core"

/**
 * Small cases at the edges of what the walks over the template keep track of: which statements
 * a node is inside, where a loop or a macro's parameters end, and which names a macro is
 * called by. Each one pins what the feature gives today.
 */
const spec = buildSpec()

const warnings = (text: string) =>
  diagnostics(analyze(text), spec, { settings: { unknownFunction: "warning" } }).map(
    (d) => `${d.code}@${d.start}-${d.end}`,
  )

describe("what a node is inside", () => {
  test("loop is defined only inside the for loop, also after its else", () => {
    expect(warnings("{% for x in y %}{% endfor %}{{ loop }}")).toEqual(["W004@31-35"])
    expect(warnings("{% for x in y %}{% else %}{% endfor %}{{ loop }}")).toEqual(["W004@41-45"])
    expect(warnings("{% for x in y %}{% else %}{{ loop.index }}{% endfor %}")).toEqual([])
  })

  test("a for loop's own iterable is not inside it", () => {
    expect(warnings("{% for x in loop %}{% endfor %}")).toEqual(["W004@12-16"])
  })

  test("loop and parent() count enclosing statements further out than the parent", () => {
    expect(warnings("{% for x in y %}{% if a %}{{ loop }}{% endif %}{% endfor %}")).toEqual([])
    expect(warnings("{% block b %}{% if a %}{{ parent() }}{% endif %}{% endblock %}")).toEqual([])
  })

  test("a macro parameter can be called, from any depth inside the macro", () => {
    expect(warnings("{{ g() }}")).toEqual(["W003@3-4"])
    expect(warnings("{% macro m(f) %}{{ f() }}{% endmacro %}")).toEqual([])
    expect(warnings("{% macro m(f=1) %}{{ f() }}{% endmacro %}")).toEqual([])
    expect(warnings("{% macro a(f) %}{% if x %}{{ f() }}{% endif %}{% endmacro %}")).toEqual([])
    expect(
      warnings("{% macro a(f) %}{% macro b() %}{{ f() }}{% endmacro %}{% endmacro %}"),
    ).toEqual([])
  })

  test("at the start of a for loop's else, the loop variable is gone", () => {
    const text = "{% for x in xs %}{{ x }}{% else %}{% endfor %}"
    const analysis = analyze(text)
    expect(
      scopeAt(analysis.ast, analysis.model, text.indexOf("{% else")).variables.map((v) => v.name),
    ).toEqual(["_context"])
  })

  test("the parents of a node are only the statements around it", () => {
    const analysis = analyze(
      '{% for a in b %}{% else %}{% embed "e" %}{% endautoescape %}{% else %}',
    )
    expect(locate(analysis.ast, 60).parents.map((p) => p.type)).toEqual(["For"])
  })

  test("an if's else body is in the outline", () => {
    const analysis = analyze("{% if a %}{% else %}{% set x = 1 %}{% endif %}")
    expect(documentSymbols(analysis).map((s) => s.name)).toEqual(["x"])
  })
})

describe("calls that are not macro calls", () => {
  const tokens = (text: string) =>
    semanticTokens(analyze(text), spec).map(
      (t) => `${text.slice(t.start, t.start + t.length)}@${t.start}:${t.type}`,
    )

  test("a method on a variable or on an imported macro is not a macro", () => {
    expect(tokens("{{ user.name() }}")).toEqual([])
    expect(tokens('{% from "t" import m %}{{ m.x() }}')).toEqual(["m@19:macro"])
  })

  test("references to a macro are its calls, not variables of the same name", () => {
    const analysis = analyze("{% macro m() %}{% endmacro %}{{ m }}")
    const symbol = symbolAt(analysis, 9)
    if (!symbol) throw new Error("no symbol")
    expect(localReferences(analysis, symbol)).toEqual([{ start: 9, end: 10 }])
  })

  test("renaming an imported macro leaves the calls through its alias alone", () => {
    const analysis = analyze('{% from "t" import m as n %}{{ n() }}')
    const symbol = symbolAt(analysis, 19)
    if (!symbol) throw new Error("no symbol")
    expect(localReferences(analysis, symbol, true)).toEqual([{ start: 19, end: 20 }])
    expect(localReferences(analysis, symbol)).toEqual([
      { start: 19, end: 20 },
      { start: 31, end: 32 },
    ])
  })

  test("a macro imported twice by the same name has each call once", () => {
    const analysis = analyze('{% from "t" import m, m %}{{ m() }}')
    const symbol = symbolAt(analysis, 19)
    if (!symbol) throw new Error("no symbol")
    expect(localReferences(analysis, symbol)).toEqual([
      { start: 19, end: 20 },
      { start: 22, end: 23 },
      { start: 29, end: 30 },
    ])
  })
})

test("a missing end tag after a space at the very start gets that space as its indent", () => {
  const analysis = analyze(" {% if a %}x")
  const [action] = codeActions(analysis, diagnostics(analysis, spec))
  expect(action.kind === "edit" && action.edits).toEqual([
    { start: 12, end: 12, newText: "\n {% endif %}\n" },
  ])
})
