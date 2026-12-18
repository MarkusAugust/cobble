import { describe, expect, test } from "bun:test"
import {
  type Analysis,
  analyze,
  ast,
  buildSpec,
  completions,
  definition,
  hover,
  localReferences,
  resolveVariables,
  scopeAt,
  semanticTokens,
  symbolAt,
  type TypeInfo,
  type TypeProvider,
  typeOfVariable,
} from "../../../src/core"
import { fc } from "../property"
import { type Runs, runPebble, TooManyPaths } from "./pebble-oracle"

/**
 * Pebble's scoping rules, from its documentation and its `ScopeChain`, `ForNode`, `SetNode` and
 * `MacroNode`:
 *
 * - A for loop evaluates its iterable before it creates the loop's scope, so the iterable sees
 *   the variables outside the loop, not the loop's own variable.
 * - A macro runs in a scope of its own that stops all lookups: it sees its parameters, the
 *   extension's global variables and what it sets itself, not the template's variables, not
 *   `_context` unless a parameter has that name, and not the template's `import … as` aliases.
 *   A parameter's default sees only the parameters before it.
 * - `set` writes to the nearest scope that already has the name, else creates it: in the
 *   macro's scope inside a macro, otherwise in the innermost scope. Only for loops and macros
 *   have scopes, so a `set` in an `if` or a `block` writes to the template, and several sets of
 *   one name in one scope are one variable.
 */
const spec = buildSpec()

/** Where each whole-word `name` starts in the text. */
const starts = (text: string, name: string) =>
  [...text.matchAll(new RegExp(`(?<![\\w.])${name}(?!\\w)`, "g"))].map((m) => m.index ?? 0)

/** The ranges of the given occurrences (by index) of `name`. */
const at = (text: string, name: string, which: number[]) => {
  const all = starts(text, name)
  return which.map((i) => ({ start: all[i], end: all[i] + name.length }))
}

/** References to the variable at occurrence `i` of `name`. */
function references(text: string, name: string, i: number, forRename = false) {
  const analysis = analyze(text)
  const symbol = symbolAt(analysis, starts(text, name)[i])
  if (symbol?.kind !== "variable") throw new Error(`no variable at ${name} #${i}`)
  return localReferences(analysis, symbol, forRename)
}

/** Where go to definition on occurrence `i` of `name` leads, or null. */
function definitionOf(text: string, name: string, i: number) {
  const d = definition(analyze(text), starts(text, name)[i])
  return d?.kind === "variable" ? d.localSelectionRange : null
}

const visibleAt = (text: string, offset: number) => {
  const analysis = analyze(text)
  return scopeAt(analysis.ast, analysis.model, offset).variables.map((v) => v.name)
}

const tokenAt = (text: string, offset: number) => {
  const t = semanticTokens(analyze(text), spec, { externalVariables: new Set(["user"]) }).find(
    (x) => x.start === offset,
  )
  return t ? `${t.type}${t.modifiers.length ? `[${t.modifiers.join(",")}]` : ""}` : "none"
}

describe("a for loop's iterable is read before its variable exists", () => {
  const text = "{% for row in rows %}{% for row in row.cells %}{{ row }}{% endfor %}{% endfor %}"

  test("the inner loop's iterable is the outer loop's variable", () => {
    expect(definitionOf(text, "row", 2)).toEqual(at(text, "row", [0])[0])
    expect(references(text, "row", 0)).toEqual(at(text, "row", [0, 2]))
    expect(references(text, "row", 1)).toEqual(at(text, "row", [1, 3]))
  })

  test("in the loop's own tag, only the variables outside it are visible", () => {
    expect(visibleAt("{% set a = 1 %}{% for x in a %}{% endfor %}", 27)).toEqual(["_context", "a"])
  })

  test("thirty loops, each over the children of the one outside it", () => {
    const depth = 30
    const nested = `{% for node in roots %}${"{% for node in node.children %}".repeat(depth)}{{ node }}${"{% endfor %}".repeat(depth + 1)}`
    // Each loop's `node` comes twice in its tag, as the variable and in the iterable.
    for (let level = 0; level <= depth; level++) {
      const variable = level === 0 ? 0 : 2 * level - 1
      const use = level === depth ? 2 * depth + 1 : 2 * level + 2
      expect(references(nested, "node", variable)).toEqual(at(nested, "node", [variable, use]))
    }
  })
})

describe("a macro sees only its parameters and its own variables", () => {
  const text =
    '{% set other = "o" %}{% macro card(item, title="t") %}{{ other }}{{ item }}{% endmacro %}{{ other }}'

  test("a variable set outside the macro is not visible inside it", () => {
    expect(references(text, "other", 0)).toEqual(at(text, "other", [0, 2]))
    expect(tokenAt(text, starts(text, "other")[1])).toBe("none")
    expect(definitionOf(text, "other", 1)).toBeNull()
  })

  test("completion in the macro offers its parameters, not the template's variables", () => {
    const inside = text.indexOf("{{ item }}") + 3
    const labels = completions(analyze(text), inside, spec)
      .filter((c) => c.kind === "variable")
      .map((c) => c.label)
    expect(labels).toContain("item")
    expect(labels).toContain("title")
    expect(labels).not.toContain("other")
    expect(labels).not.toContain("_context")
    expect(labels).not.toContain("request")
  })

  test("_context is the template's context outside macros, and only a parameter inside", () => {
    expect(tokenAt("{{ _context.foo }}", 3)).toBe("variable[readonly]")
    expect(tokenAt("{% macro m() %}{{ _context }}{% endmacro %}", 18)).toBe("none")
    expect(tokenAt("{% macro m(_context) %}{{ _context }}{% endmacro %}", 26)).toBe("parameter")
  })

  test("the template's import aliases and outside variables are not visible inside", () => {
    const aliases = '{% import "f" as forms %}{% macro m() %}{{ forms.input() }}{% endmacro %}'
    expect(tokenAt(aliases, starts(aliases, "forms")[1])).toBe("none")
    expect(tokenAt(aliases, aliases.indexOf("input"))).toBe("none")
    const own = '{% macro m() %}{% import "f" as forms %}{{ forms.input() }}{% endmacro %}'
    expect(tokenAt(own, starts(own, "forms")[1])).toBe("variable[readonly]")
    expect(tokenAt(own, own.indexOf("input"))).toBe("macro")
    const outside = "{% macro m() %}{{ user }}{{ request }}{% endmacro %}{{ user }}{{ request }}"
    expect(starts(outside, "user").map((o) => tokenAt(outside, o))).toEqual([
      "none",
      "variable[readonly]",
    ])
    expect(starts(outside, "request").map((o) => tokenAt(outside, o))).toEqual([
      "none",
      "variable[readonly]",
    ])
  })

  test("a parameter's default sees only the parameters before it", () => {
    const defaults = "{% set s = 1 %}{% macro m(a, b=a, c=d, d=s) %}{% endmacro %}"
    expect(definitionOf(defaults, "a", 1)).toEqual(at(defaults, "a", [0])[0])
    expect(definitionOf(defaults, "d", 0)).toBeNull()
    expect(definitionOf(defaults, "s", 1)).toBeNull()
  })

  test("a variable a macro sets in a loop lives on after the loop", () => {
    const loop = "{% macro m() %}{% for v in vs %}{% set y = v %}{% endfor %}{{ y }}{% endmacro %}"
    expect(definitionOf(loop, "y", 1)).toEqual(at(loop, "y", [0])[0])
  })
})

describe("several sets of one name in one scope are one variable", () => {
  test("a running total is one variable from its first set to its last use", () => {
    const text =
      "{% set total = 0 %}{% set total = total + v1 %}{% set total = total + v2 %}{{ total }}"
    const all = at(text, "total", [0, 1, 2, 3, 4, 5])
    for (let i = 0; i < 6; i++) expect(references(text, "total", i)).toEqual(all)
    expect(references(text, "total", 0, true)).toEqual(all)
    expect(definitionOf(text, "total", 5)).toEqual(all[3])
    expect(definitionOf(text, "total", 2)).toEqual(all[0])
    expect(definitionOf(text, "total", 4)).toEqual(all[1])
  })

  test("a set in a loop body changes a variable that exists outside the loop", () => {
    const text = "{% set t = 0 %}{% for v in vs %}{% set t = t + v %}{% endfor %}{{ t }}"
    expect(references(text, "t", 0)).toEqual(at(text, "t", [0, 1, 2, 3]))
    expect(definitionOf(text, "t", 3)).toEqual(at(text, "t", [1])[0])
  })

  test("a set in a loop body of a new name belongs to the loop", () => {
    const text = "{% for v in vs %}{% set u = v %}{{ u }}{% endfor %}{{ u }}"
    expect(references(text, "u", 0)).toEqual(at(text, "u", [0, 1]))
    expect(definitionOf(text, "u", 2)).toBeNull()
  })

  test("a set in an if writes to the template, and each branch starts from before the if", () => {
    const text = "{% if a %}{% set x = 1 %}{% else %}{{ x }}{% set x = 2 %}{% endif %}{{ x }}"
    expect(definitionOf(text, "x", 1)).toBeNull()
    expect(references(text, "x", 0)).toEqual(at(text, "x", [0, 2, 3]))
    expect(definitionOf(text, "x", 3)).toEqual(at(text, "x", [2])[0])
  })

  test("a set in a block writes to the template", () => {
    const text = "{% block b %}{% set x = 1 %}{% endblock %}{{ x }}"
    expect(definitionOf(text, "x", 1)).toEqual(at(text, "x", [0])[0])
  })

  test("a set of a loop's own variable is that variable", () => {
    const text = "{% for x in xs %}{% set x = x + 1 %}{{ x }}{% endfor %}"
    expect(references(text, "x", 0)).toEqual(at(text, "x", [0, 1, 2, 3]))
  })
})

/** Pieces that set, loop over and use a few names, inside and outside macros. */
const PIECES = [
  ...["{% set a = a %}", "{% set b = a %}", "{% set a = b ~ 1 %}", "{% set c = c %}"],
  ...["{% for a in a %}", "{% for b in a.x %}", "{% else %}", "{% endfor %}"],
  ...["{% if a %}", "{% elseif b %}", "{% else %}", "{% endif %}"],
  ...["{% macro m(a, b=a) %}", "{% macro n(c=b) %}", "{% endmacro %}"],
  ...["{% block x %}", "{% endblock %}", '{% import "t" as c %}'],
  ...["{{ a }}", "{{ b }}", "{{ c }}", "{{ a.b(c) }}", "x"],
]
const template = fc
  .array(fc.constantFrom(...PIECES), { maxLength: 30 })
  .map((pieces) => pieces.join(""))

/** Every variable expression and every name a statement introduces, as positions. */
function namePositions(analysis: Analysis): number[] {
  const out: number[] = []
  ast.walk(analysis.ast.body, (node) => {
    if (node.type === "Set" && node.name) out.push(node.name.range.start)
    if (node.type === "For" && node.variable) out.push(node.variable.range.start)
    if (node.type === "Macro") for (const p of node.params) out.push(p.name.range.start)
    for (const expr of ast.nodeExpressions(node))
      ast.walkExpr(expr, (e) => {
        if (e.type === "Variable") out.push(e.range.start)
      })
  })
  return out.sort((x, y) => x - y)
}

/** The references of every variable, as groups of positions. */
function groups(analysis: Analysis): Map<number, string> {
  const out = new Map<number, string>()
  for (const p of namePositions(analysis)) {
    const symbol = symbolAt(analysis, p)
    if (symbol?.kind !== "variable") continue
    out.set(
      p,
      localReferences(analysis, symbol)
        .map((r) => r.start)
        .join(","),
    )
  }
  return out
}

describe("references and rename", () => {
  test("every place in a variable's references finds the same references", () => {
    fc.assert(
      fc.property(template, (text) => {
        const found = groups(analyze(text))
        for (const [p, group] of found) {
          expect(group.split(",").map(Number)).toContain(p)
          for (const q of group.split(",").map(Number))
            if (found.has(q)) expect(found.get(q)).toBe(group)
        }
      }),
    )
  })

  test("renaming a variable everywhere its references are keeps every other name's meaning", () => {
    fc.assert(
      fc.property(template, fc.nat(), (text, pick) => {
        const analysis = analyze(text)
        const before = groups(analysis)
        const chosen = [...before.keys()]
        if (chosen.length === 0) return
        const p = chosen[pick % chosen.length]
        const symbol = symbolAt(analysis, p)
        if (symbol?.kind !== "variable") return
        const ranges = localReferences(analysis, symbol, true)
        // Rename to a name of the same length, so no other position moves.
        const fresh = "q".repeat(symbol.name.length)
        let renamed = text
        for (const r of ranges) renamed = renamed.slice(0, r.start) + fresh + renamed.slice(r.end)
        expect(groups(analyze(renamed))).toEqual(before)
      }),
    )
  })
})

/**
 * For each whole-word `name` in the text, in order: where go to definition leads (as the index
 * of an occurrence, or "-"), its references (as indices) and its highlighting.
 */
function occurrences(text: string, name: string): string[] {
  const analysis = analyze(text)
  const all = starts(text, name)
  const tokens = semanticTokens(analysis, spec, { externalVariables: new Set(["user"]) })
  return all.map((p) => {
    const d = definition(analysis, p)
    const def = d?.kind === "variable" ? all.indexOf(d.localSelectionRange.start) : "-"
    const symbol = symbolAt(analysis, p)
    const refs =
      symbol?.kind === "variable"
        ? localReferences(analysis, symbol, true)
            .map((r) => all.indexOf(r.start))
            .join(",")
        : "-"
    const t = tokens.find((x) => x.start === p)
    const token = t ? `${t.type}${t.modifiers.length ? `[${t.modifiers.join(",")}]` : ""}` : "none"
    return `def ${def} refs ${refs} ${token}`
  })
}

describe("scopes of embeds, imports and the loop's own names", () => {
  test("a set in an embed's body stays in the embed", () => {
    const text =
      '{% embed "card" %}{% block body %}{% set x = 1 %}{{ x }}{% endblock %}{% endembed %}{{ x }}'
    expect(occurrences(text, "x")).toEqual([
      "def - refs 0,1 variable[declaration]",
      "def 0 refs 0,1 variable",
      "def - refs - none",
    ])
  })

  test("an import in a for loop's else is visible after it in the else", () => {
    const text =
      '{% for i in l %}{% else %}{% import "f" as forms %}{{ forms.input() }}{% endfor %}'
    expect(occurrences(text, "forms")).toEqual([
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1 variable[readonly]",
    ])
    expect(tokenAt(text, text.indexOf("input"))).toBe("macro")
  })

  test("an import in an embed is visible only in the embed", () => {
    const text =
      '{% embed "e" %}{% block b %}{% import "f" as forms %}{{ forms }}{% endblock %}{% endembed %}{{ forms }}'
    expect(occurrences(text, "forms")).toEqual([
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1 variable[readonly]",
      "def - refs - none",
    ])
  })

  test("an import in an if is known in the whole template", () => {
    const before = '{{ forms.input() }}{% if c %}{% import "f" as forms %}{% endif %}'
    expect(tokenAt(before, 3)).toBe("variable[readonly]")
    const text = '{% if c %}{% import "f" as forms %}{% endif %}{{ forms.input() }}'
    expect(occurrences(text, "forms")).toEqual([
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1 variable[readonly]",
    ])
  })

  test("setting loop makes a variable of its own, apart from the loop's", () => {
    expect(
      occurrences("{% for x in xs %}{% set loop = loop %}{{ loop }}{% endfor %}", "loop"),
    ).toEqual([
      "def - refs 0,2 variable[declaration]",
      "def - refs - variable[readonly]",
      "def 0 refs 0,2 variable",
    ])
    // Each round puts `loop` again before the body.
    expect(
      occurrences("{% for x in xs %}{{ loop }}{% set loop = 1 %}{% endfor %}", "loop"),
    ).toEqual(["def - refs - variable[readonly]", "def - refs 1 variable[declaration]"])
  })
})

describe("a loop's next round reads what the body set on the round before", () => {
  test("a use before the set in the body is the same variable", () => {
    const prev =
      "{% for item in items %}{% if item.g != prev %}{{ item.g }}{% endif %}{% set prev = item.g %}{% endfor %}"
    expect(occurrences(prev, "prev")).toEqual([
      "def 1 refs 0,1 variable",
      "def - refs 0,1 variable[declaration]",
    ])
    const total = "{% for v in vs %}{% set total = total + v %}{% endfor %}"
    expect(occurrences(total, "total")).toEqual([
      "def - refs 0,1 variable[declaration]",
      "def 0 refs 0,1 variable",
    ])
  })

  test("the loop variable is put again each round, so it is not the set's", () => {
    expect(occurrences("{% for x in xs %}{{ x }}{% set x = 2 %}{{ x }}{% endfor %}", "x")).toEqual([
      "def - refs 0,1,2,3 variable[declaration]",
      "def 0 refs 0,1,2,3 variable",
      "def - refs 0,1,2,3 variable[declaration]",
      "def 2 refs 0,1,2,3 variable",
    ])
  })

  test("a set in an inner loop and one in the outer body become one variable", () => {
    const text =
      "{% for b in bs %}{% for a in as %}{% set c = c %}{% else %}{% set c = 1 %}{% endfor %}{% endfor %}"
    expect(occurrences(text, "c")).toEqual([
      "def - refs 0,1,2 variable[declaration]",
      "def 0 refs 0,1,2 variable",
      "def - refs 0,1,2 variable[declaration]",
    ])
  })
})

describe("a template that extends another", () => {
  test("its blocks run after all its top-level sets", () => {
    const text = '{% extends "base" %}{% block c %}{{ title }}{% endblock %}{% set title = "x" %}'
    expect(occurrences(text, "title")).toEqual([
      "def 1 refs 0,1 variable",
      "def - refs 0,1 variable[declaration]",
    ])
  })

  test("a block in a top-level loop is rendered by the parent, outside the loop", () => {
    const text =
      '{% extends "p" %}{% set a = 1 %}{% for a in xs %}{% block x %}{{ a }}{% endblock %}{% endfor %}'
    expect(occurrences(text, "a")).toEqual([
      "def - refs 0,2 variable[declaration]",
      "def - refs 1 variable[declaration]",
      "def 0 refs 0,2 variable",
    ])
  })

  test("a set inside an if at the top level never runs", () => {
    const text =
      '{% extends "base" %}{% if a %}{% set t = 1 %}{% endif %}{% block c %}{{ t }}{% endblock %}'
    expect(occurrences(text, "t")).toEqual([
      "def - refs 0 variable[declaration]",
      "def - refs - none",
    ])
  })
})

describe("aliases the macro cannot see", () => {
  const text =
    '{% import "f" as forms %}{% macro m() %}{{ forms.input() }}{% endmacro %}{{ forms.input() }}'
  const analysis = analyze(text)
  const inside = text.indexOf("input")
  const outside = text.lastIndexOf("input")

  test("no definition, symbol or reference for a call through them", () => {
    expect(definition(analysis, inside)).toBeNull()
    expect(symbolAt(analysis, inside)).toBeNull()
    const symbol = symbolAt(analysis, outside)
    if (symbol?.kind !== "macro") throw new Error("no macro")
    expect(localReferences(analysis, symbol).map((r) => r.start)).toEqual([outside])
  })

  test("from … import as names a macro, whose references are its calls", () => {
    const from = '{% from "f" import input as field %}{{ field() }}{{ field }}'
    // The call is renamed with the alias; `{{ field }}` is no variable at all.
    expect(occurrences(from, "field")).toEqual([
      "def - refs 0,1 macro[declaration]",
      "def - refs - macro",
      "def - refs - none",
    ])
  })
})

describe("types follow the loop the variable comes from", () => {
  const type = (name: string, args: TypeInfo[] = []): TypeInfo => ({ raw: name, name, args })
  const list = (of: TypeInfo): TypeInfo => ({ raw: `List<${of.raw}>`, name: "List", args: [of] })
  const property = (name: string, t: TypeInfo) => ({ name, type: t, detail: name })
  const types: TypeProvider = {
    externalVariable: (name) =>
      name === "rows" ? { type: list(type("Row")), detail: "rows" } : undefined,
    externalVariableNames: () => ["rows"],
    propertiesOf: (t) =>
      t.name === "Row"
        ? [property("cells", list(type("Cell")))]
        : t.name === "Cell"
          ? [property("value", type("String"))]
          : [],
    elementType: (t) => (t.name === "List" ? t.args[0] : undefined),
  }
  const members = (source: string) => {
    const at = source.indexOf("§")
    const text = source.replace("§", "")
    return completions(analyze(text), at, spec, { types }).map((c) => c.label)
  }

  test("the inner loop's iterable has the outer loop's type, and its variable the element's", () => {
    expect(members("{% for row in rows %}{% for row in row.§cells %}")).toContain("cells")
    expect(
      members("{% for row in rows %}{% for row in row.cells %}{{ row.§ }}{% endfor %}{% endfor %}"),
    ).toContain("value")
  })
})

describe("inside a macro, the controller's and Spring's variables are not there", () => {
  const types: TypeProvider = {
    externalVariable: (name) =>
      name === "u" ? { type: { raw: "User", name: "User", args: [] }, detail: "u" } : undefined,
    externalVariableNames: () => ["u"],
    propertiesOf: () => [],
    elementType: () => undefined,
  }
  test("in completion, hover and types", () => {
    const text = "{% macro m() %}{{ u }}{{ request }}{% endmacro %}{{ u }}"
    const analysis = analyze(text)
    const [inside, outside] = starts(text, "u")
    const labels = completions(analysis, inside, spec, { types }).map((c) => c.label)
    expect(labels).not.toContain("u")
    expect(labels).not.toContain("request")
    expect(hover(analysis, inside, spec, { types })).toBeNull()
    expect(hover(analysis, text.indexOf("request"), spec, { types })).toBeNull()
    expect(typeOfVariable("u", analysis, inside, types)).toBeUndefined()
    expect(typeOfVariable("u", analysis, outside, types)?.type.name).toBe("User")
  })

  test("hover on _context outside a macro calls it the template's context", () => {
    expect(hover(analyze("{{ _context }}"), 3, spec)?.markdown).toContain("template's context")
  })
})

/** Inputs from mutation testing, each pinned to what Pebble does with it. */
const PINNED: [string, string, string, string[]][] = [
  [
    "an import in a loop's if, a set in its else",
    '{% macro m() %}{% for i in xs %}{% if c %}{% set y = 1 %}{% else %}{% import "f" as y %}{{ i }}{{ i }}{% endif %}{{ y }}{% endfor %}{% endmacro %}',
    "y",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs - variable[declaration,readonly]",
      "def 1 refs 0,1,2 variable[readonly]",
    ],
  ],
  [
    "an import in an if, a set in its else, in a loop",
    '{% for i in xs %}{% if c %}{% import "f" as y %}{% else %}{% set y = 1 ~ 2 ~ 3 ~ 4 %}{% endif %}{% endfor %}',
    "y",
    ["def - refs - variable[declaration,readonly]", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "a set in a loop's if",
    "{% for i in xs %}{% if c %}{% set y = 1 %}{% else %}{{ i }}{{ i }}{{ i }}{% endif %}{% endfor %}{{ y }}",
    "y",
    ["def - refs 0 variable[declaration]", "def - refs - none"],
  ],
  [
    "an import and an if in a loop",
    '{% for i in xs %}{% import "f" as y %}{% if c %}{% import "f" as y %}{% else %}{% set y = 1 ~ 2 ~ 3 ~ 4 %}{% endif %}{% endfor %}',
    "y",
    [
      "def - refs - variable[declaration,readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs 0,1,2 variable[declaration]",
    ],
  ],
  [
    "a loop variable after the loop",
    "{% for x in xs %}{% else %}{{ 1 }}{{ 1 }}{{ 1 }}{{ 1 }}{% endfor %}{{ x }}",
    "x",
    ["def - refs 0 variable[declaration]", "def - refs - none"],
  ],
  [
    "sets in if, elseif and a larger else",
    "{% if a %}{% set y = 1 %}{% elseif b %}{% set y = 2 %}{% else %}{{ 1 }}{{ 1 }}{{ 1 }}{{ 1 }}{{ 1 }}{% endif %}{{ y }}",
    "y",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 1 refs 0,1,2 variable",
    ],
  ],
  [
    "a set in an if before an import of its name",
    '{% if c %}{% set a = 1 %}{% else %}{{ 1 }}{{ 1 }}{{ 1 }}{% endif %}{{ a }}{% import "f" as a %}',
    "a",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def 0 refs 0,1,2 variable",
      "def - refs - variable[declaration,readonly]",
    ],
  ],
  [
    "the larger branch sets more",
    "{% if c %}{% set y = 1 %}{% set z = 1 %}{% set z = 1 %}{% else %}{% set y = 2 %}{% endif %}{{ y }}",
    "y",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 1 refs 0,1,2 variable",
    ],
  ],
  [
    "a set in the smaller branch",
    "{% if c %}{% set y = 1 %}{% else %}{{ 1 }}{{ 1 }}{{ 1 }}{% endif %}{{ y }}",
    "y",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "a set in a for loop's else",
    "{% for x in xs %}{% else %}{% set a = 1 %}{% endfor %}{{ a }}",
    "a",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "the else does not see the body's set",
    "{% set a = 0 %}{% for x in xs %}{% set a = 1 %}{% else %}{{ a }}{% endfor %}",
    "a",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 0 refs 0,1,2 variable",
    ],
  ],
  [
    "a set of a loop variable, then an inner loop of the same name",
    "{% for x in xs %}{% set b = x %}{% for x in ys %}{{ x }}{% endfor %}{% endfor %}",
    "x",
    [
      "def - refs 0,1 variable[declaration]",
      "def 0 refs 0,1 variable",
      "def - refs 2,3 variable[declaration]",
      "def 2 refs 2,3 variable",
    ],
  ],
]

describe("cases from mutation testing", () => {
  for (const [title, text, name, expected] of PINNED)
    test(title, () => expect(occurrences(text, name)).toEqual(expected))

  test("a method on a set variable is no macro", () => {
    const text = "{% set a = 1 %}{{ a.b() }}"
    expect(tokenAt(text, text.indexOf("b("))).toBe("none")
  })

  test("a set is not visible at its own start, and an else's set is at its end", () => {
    expect(visibleAt("{% set a = 1 %}", 0)).toEqual(["_context"])
    const text = "{% for x in xs %}{% else %}{% set a = 1 %}{% endfor %}"
    expect(visibleAt(text, text.indexOf("{% endfor"))).toEqual(["_context", "a"])
  })

  test("inFor is false before a loop", () => {
    const analysis = analyze("{% for x in xs %}{% endfor %}")
    expect(scopeAt(analysis.ast, analysis.model, 0).inFor).toBe(false)
  })

  test("a parameter's default sees the parameters before it, not itself", () => {
    const two = "{% macro m(a, b=a) %}{% endmacro %}"
    const atEnd = starts(two, "a")[1] + 1
    expect(visibleAt(two, atEnd)).toEqual(["a"])
    expect(occurrences("{% macro m(a=a) %}{% endmacro %}", "a")).toEqual([
      "def - refs 0 parameter[declaration]",
      "def - refs - none",
    ])
  })
})

describe("what Pebble itself would read", () => {
  /**
   * Imports outside loops, macros and embeds are known in the whole template on purpose, so a
   * use before one resolves to the alias where Pebble has nothing yet; that is not checked.
   */
  const ORACLE_PIECES = [
    ...['{% extends "p" %}', '{% import "t" as c %}'],
    ...["{% set a = a %}", "{% set b = a %}", "{% set a = b ~ 1 %}", "{% set c = c %}"],
    ...["{% for a in a %}", "{% for b in a %}", "{% else %}", "{% endfor %}"],
    ...["{% if a %}", "{% elseif b %}", "{% else %}", "{% endif %}"],
    ...["{% macro m(a, b=a) %}", "{% macro n(c=b) %}", "{% endmacro %}"],
    ...[
      "{% block x %}",
      "{% endblock %}",
      '{% embed "e" %}{% block y %}',
      "{% endblock %}{% endembed %}",
    ],
    ...["{% filter upper %}", "{% endfilter %}", "{{ a }}", "{{ b }}", "{{ c }}"],
    // Blocks nested in blocks run with the block around them.
    ...["{% block o %}{% set c = 1 %}{% block i %}{{ c }}", "{% endblock %}{% endblock %}"],
  ]
  const pebbleTemplate = fc
    .array(fc.constantFrom(...ORACLE_PIECES), { maxLength: 14 })
    .map((pieces) => pieces.join(""))

  test("each use reads a variable Pebble may give it, and renaming that keeps the use", () => {
    fc.assert(
      fc.property(pebbleTemplate, (text) => {
        const analysis = analyze(text)
        let runs: Runs
        try {
          runs = runPebble(analysis)
        } catch (e) {
          if (e instanceof TooManyPaths) return
          throw e
        }
        const resolution = resolveVariables(analysis.ast, analysis.model)
        const uses: ast.VariableExpr[] = []
        ast.walk(analysis.ast.body, (node) => {
          for (const expr of ast.nodeExpressions(node))
            ast.walkExpr(expr, (e) => {
              if (e.type === "Variable") uses.push(e)
            })
        })
        for (const e of uses) {
          const read = runs.reads.get(e.range.start)
          if (!read) continue
          const sites = [...read].filter((s) => /^\d+$/.test(s)).map(Number)
          const v = resolution.variables.get(e)
          if (v && v.kind !== "loop" && v.kind !== "context" && v.kind !== "import-alias")
            expect(read).toContain(String(v.range?.start))
          if (sites.length > 0) expect(v).toBeDefined()
          for (const site of sites) {
            const symbol = symbolAt(analysis, site)
            if (symbol?.kind !== "variable") continue
            expect(localReferences(analysis, symbol, true).map((r) => r.start)).toContain(
              e.range.start,
            )
          }
        }
        // Names that write the same entry of the same scope are one variable.
        const entries = new Map<string, number[]>()
        for (const [site, written] of runs.writes)
          for (const entry of written) entries.set(entry, [...(entries.get(entry) ?? []), site])
        for (const sites of entries.values())
          expect(new Set(sites.map((s) => resolution.bindings.get(s))).size).toBe(1)
      }),
    )
  })
})

/** Inputs from the second round of mutation testing, each pinned to what Pebble does. */
const PINNED_AGAIN: [string, string, string, string[]][] = [
  [
    "two sets of a name new in the loop do not outlive it",
    "{% for x in xs %}{% set b = 1 %}{% set b = 2 %}{% endfor %}{{ b }}",
    "b",
    [
      "def - refs 0,1 variable[declaration]",
      "def - refs 0,1 variable[declaration]",
      "def - refs - none",
    ],
  ],
  [
    "in a child template, an import after a set of its name wins after it",
    '{% extends "b" %}{% set forms = 1 %}{% import "f" as forms %}{% block c %}{{ forms }}{% endblock %}',
    "forms",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs - variable[declaration,readonly]",
      "def 1 refs 0,1,2 variable[readonly]",
    ],
  ],
  [
    "a loop variable named loop hides the loop's metadata",
    "{% for loop in xs %}{{ loop }}{% endfor %}",
    "loop",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "imports of one alias in nested loops are one variable with what reads them",
    '{% for k in ks %}{% import "f" as a %}{% for i in is %}{{ a }}{% import "g" as a %}{% import "g" as a %}{% endfor %}{% import "h" as a %}{% endfor %}',
    "a",
    [
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1,2,3,4 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs - variable[declaration,readonly]",
    ],
  ],
  [
    "a template alias, imports of it in a loop and a set after are one variable",
    '{% import "f" as a %}{% for i in xs %}{{ a }}{% import "g" as a %}{% import "h" as a %}{% endfor %}{% set a = 1 %}',
    "a",
    [
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1,2,3,4 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs 0,1,2,3,4 variable[declaration]",
    ],
  ],
  [
    "a loop variable set in its body is apart from the outer loop's set",
    "{% for i in xs %}{% set x = 0 %}{% for x in ys %}{% set x = 1 %}{% endfor %}{% endfor %}",
    "x",
    [
      "def - refs 0 variable[declaration]",
      "def - refs 1,2 variable[declaration]",
      "def - refs 1,2 variable[declaration]",
    ],
  ],
  [
    "a macro defined in a loop takes no part in its rounds",
    "{% for i in xs %}{% macro m() %}{{ y }}{% endmacro %}{% set y = 1 %}{% endfor %}",
    "y",
    ["def - refs - none", "def - refs 1 variable[declaration]"],
  ],
  [
    "an inner loop variable hides an outer set of its name",
    "{% for x in xs %}{% set b = 1 %}{% for a in as %}{% for b in bs %}{{ b }}{{ c }}{% endfor %}{% endfor %}{% endfor %}",
    "b",
    [
      "def - refs 0 variable[declaration]",
      "def - refs 1,2 variable[declaration]",
      "def 1 refs 1,2 variable",
    ],
  ],
  [
    "an alias imported again in a loop is one variable",
    '{% import "f" as a %}{% for i in xs %}{{ a }}{% import "g" as a %}{% endfor %}',
    "a",
    [
      "def - refs - variable[declaration,readonly]",
      "def 0 refs 0,1,2 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
    ],
  ],
  [
    "a loop in a macro defined in a loop takes no part in the outer rounds",
    "{% for i in xs %}{% macro m() %}{% for j in ys %}{{ y }}{% endfor %}{% endmacro %}{% set y = 1 %}{% endfor %}",
    "y",
    ["def - refs - none", "def - refs 1 variable[declaration]"],
  ],
  [
    "a set in an inner loop finds the outer loop's variable on the next round",
    "{% for a in as %}{% set u = 0 %}{% for b in bs %}{% set t = 1 %}{% endfor %}{% set t = 2 %}{% endfor %}",
    "t",
    ["def - refs 0,1 variable[declaration]", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "a use in an inner loop reads the outer loop's later set on the next round",
    "{% for a in as %}{% for b in bs %}{{ t }}{% endfor %}{% set t = 1 %}{% endfor %}",
    "t",
    ["def 1 refs 0,1 variable", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "an import after a set of its name wins after it",
    '{% set forms = 1 %}{% import "f" as forms %}{{ forms }}',
    "forms",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs - variable[declaration,readonly]",
      "def 1 refs 0,1,2 variable[readonly]",
    ],
  ],
  [
    "in a macro's loop, a use before a set reads it on the next round",
    "{% macro m() %}{% for x in xs %}{{ b }}{% set b = 1 %}{% endfor %}{% endmacro %}",
    "b",
    ["def 1 refs 0,1 variable", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "in a macro's loop, a set in an inner loop reaches a use on the next round",
    "{% macro m() %}{% for a in as %}{% set z = 1 %}{{ b }}{% for c in cs %}{% set b = 1 %}{% endfor %}{% endfor %}{% endmacro %}",
    "b",
    ["def 1 refs 0,1 variable", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "an import in a loop is not known after the loop",
    '{% for x in xs %}{% import "f" as forms %}{% endfor %}{{ forms.input() }}',
    "forms",
    ["def - refs - variable[declaration,readonly]", "def - refs - none"],
  ],
  [
    "an import in a macro is not known outside it",
    '{% macro m() %}{% import "f" as a %}{% endmacro %}{{ a.b() }}',
    "a",
    ["def - refs - variable[declaration,readonly]", "def - refs - none"],
  ],
  [
    "a child template's top-level embed is read on its own",
    '{% extends "b" %}{% embed "e" %}{% set y = 1 %}{% block c %}{{ y }}{% endblock %}{% endembed %}',
    "y",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "a block in a child template's macro belongs to the macro",
    '{% extends "b" %}{% macro m(a) %}{% block c %}{{ a }}{% endblock %}{% endmacro %}',
    "a",
    ["def - refs 0,1 parameter[declaration]", "def 0 refs 0,1 parameter"],
  ],
  [
    "a nested block in a child's deferred block runs with it",
    '{% extends "b" %}{% for x in xs %}{% block o %}{% set y = 1 %}{% block i %}{{ y }}{% endblock %}{% endblock %}{% endfor %}',
    "y",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "a block in a macro in a child's top-level loop belongs to the macro",
    '{% extends "b" %}{% for x in xs %}{% macro m(a) %}{% block c %}{{ a }}{% endblock %}{% endmacro %}{% endfor %}',
    "a",
    ["def - refs 0,1 parameter[declaration]", "def 0 refs 0,1 parameter"],
  ],
  [
    "a block in an embed in a child's top-level loop belongs to the embed",
    '{% extends "b" %}{% for x in xs %}{% embed "e" %}{% set y = 1 %}{% block c %}{{ y }}{% endblock %}{% endembed %}{% endfor %}',
    "y",
    ["def - refs 0,1 variable[declaration]", "def 0 refs 0,1 variable"],
  ],
  [
    "a child's block in a top-level loop does not see the loop variable",
    '{% extends "b" %}{% for x in xs %}{% block c %}{{ x }}{% endblock %}{% endfor %}',
    "x",
    ["def - refs 0 variable[declaration]", "def - refs - none"],
  ],
  [
    "each deferred block of a child runs on its own",
    '{% extends "b" %}{% for x in xs %}{% block c %}{% set y = 1 %}{% endblock %}{% endfor %}{% block d %}{{ y }}{% endblock %}',
    "y",
    ["def - refs 0 variable[declaration]", "def - refs - none"],
  ],
  [
    "a set inside a macro hides the template's alias of that name",
    '{% import "f" as a %}{% macro m() %}{% set a = x %}{{ a.b() }}{% endmacro %}',
    "a",
    [
      "def - refs - variable[declaration,readonly]",
      "def - refs 1,2 variable[declaration]",
      "def 1 refs 1,2 variable",
    ],
  ],
  [
    "a from-import alias's references are only its calls",
    '{% from "f" import input as field %}{{ field() }}{{ other() }}',
    "field",
    ["def - refs 0,1 macro[declaration]", "def - refs - macro"],
  ],
]

describe("cases from the second round of mutation testing", () => {
  for (const [title, text, name, expected] of PINNED_AGAIN)
    test(title, () => expect(occurrences(text, name)).toEqual(expected))

  const scope = (text: string, offset: number) => {
    const analysis = analyze(text)
    const s = scopeAt(analysis.ast, analysis.model, offset)
    return [s.variables.map((v) => v.name).join(","), s.enclosing.map((n) => n.type).join(",")]
  }

  test("the scope at the edges of a child template's top-level statements", () => {
    const text = '{% extends "b" %}{% block c %}{% endblock %}'
    expect(scope(text, text.indexOf("{% block"))).toEqual(["_context", ""])
    expect(scope('{% extends "b" %} {% block c %}{% endblock %}', 17)).toEqual(["_context", ""])
    const deferred =
      '{% extends "b" %}{% for x in xs %}{% block c %}{{ y }}{% endblock %}{% endfor %}'
    expect(scope(deferred, deferred.indexOf("{{ y") + 3)).toEqual(["_context", "Block"])
  })

  test("an alias is not visible before its import in a macro", () => {
    const text = '{% macro m(x) %}{% import "f" as a %}{% endmacro %}'
    expect(scope(text, text.indexOf("{% import"))).toEqual(["x", "Macro"])
    expect(scope(text, text.indexOf('"f"'))).toEqual(["x", "Macro,Import"])
  })

  test("a call through a name a macro set itself is no macro call", () => {
    const text = '{% import "f" as a %}{% macro m() %}{% set a = x %}{{ a.b() }}{% endmacro %}'
    const analysis = analyze(text)
    const b = text.indexOf("b()")
    expect(definition(analysis, b)).toBeNull()
    expect(symbolAt(analysis, b)).toBeNull()
    expect(tokenAt(text, b)).toBe("none")
  })

  test("calls through an import in a loop or a macro are not known outside it", () => {
    const loop = '{% for x in xs %}{% import "f" as forms %}{% endfor %}{{ forms.input() }}'
    expect(tokenAt(loop, loop.indexOf("input"))).toBe("none")
    const macro = '{% macro m() %}{% import "f" as a %}{% endmacro %}{{ a.b() }}'
    expect(tokenAt(macro, macro.indexOf("b()"))).toBe("none")
  })

  test("a variable found at an offset has every set the loops tie to it", () => {
    const text =
      "{% for a in as %}{% for b in bs %}{% set c = 1 %}{{ c }}{% endfor %}{% set c = 2 %}{% set c = 3 %}{% endfor %}"
    const analysis = analyze(text)
    const c = scopeAt(analysis.ast, analysis.model, text.indexOf("{{ c") + 3).variables.find(
      (v) => v.name === "c",
    )
    const sets = starts(text, "c").filter((p) => text.slice(p - 7, p) === "{% set ")
    expect(c?.binding?.sites.map((r) => r.start).sort((x, y) => x - y)).toEqual(sets)
    // And when the variable at the offset is the one merged into the other.
    const merged =
      "{% for a in as %}{% for b in bs %}{% set c = 1 %}{% set c = 2 %}{% endfor %}{% set c = 0 %}here{% endfor %}"
    const m = analyze(merged)
    const sites = scopeAt(m.ast, m.model, merged.indexOf("here"))
      .variables.find((v) => v.name === "c")
      ?.binding?.sites.map((r) => r.start)
      .sort((x, y) => x - y)
    expect(sites).toEqual(starts(merged, "c").filter((p) => merged.slice(p - 7, p) === "{% set "))
    // A set after the loops have tied them is one variable with them too.
    expect(occurrences(text, "c")).toEqual([
      "def - refs 0,1,2,3 variable[declaration]",
      "def 0 refs 0,1,2,3 variable",
      "def - refs 0,1,2,3 variable[declaration]",
      "def - refs 0,1,2,3 variable[declaration]",
    ])
  })

  test("known limit: an import in an inner loop stays apart from the outer variable", () => {
    // On the inner loop's next round, `set c = c` reads and writes the imported `c`, so Pebble
    // has one variable here. The walk merges the inner loop's uses and sets into the outer
    // variable when the outer `set` reaches them, and the import, which only reaches the inner
    // loop, no longer finds them there: renaming the alias leaves the sets alone.
    const text =
      '{% for b in a %}{% set c = 1 %}{% for a in a %}{% set c = c %}{% import "t" as c %}{% endfor %}{% endfor %}'
    expect(occurrences(text, "c")).toEqual([
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 0 refs 0,1,2 variable",
      "def - refs - variable[declaration,readonly]",
    ])
  })

  test("hover on _context names what it is", () => {
    expect(hover(analyze("{{ _context }}"), 3, spec)?.markdown).toBe(
      "`_context`\n\nBuilt-in variable\n\nthe template's context",
    )
  })
})

/** Inputs from the third round of mutation testing, each pinned to what Pebble does. */
const PINNED_THIRD: [string, string, string, string[]][] = [
  [
    "an outer use does not read an inner loop's set",
    "{% for a in as %}{{ t }}{% for b in bs %}{{ t }}{% set t = 1 %}{% endfor %}{% endfor %}",
    "t",
    ["def - refs - none", "def 2 refs 1,2 variable", "def - refs 1,2 variable[declaration]"],
  ],
  [
    "sets in two embeds in a loop stay apart, as each embed's scope is new",
    '{% for x in z %}{% embed "e" %}{% embed "e" %}{% set a = z %}{% endembed %}{% set a = z %}',
    "a",
    ["def - refs 0 variable[declaration]", "def - refs 1 variable[declaration]"],
  ],
  [
    "a use three loops deep reads the outer loop's later set on the next round",
    "{% for a in as %}{% for b in bs %}{% for c in cs %}{{ t }}{% endfor %}{% endfor %}{% set t = 1 %}{% endfor %}",
    "t",
    ["def 1 refs 0,1 variable", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "unclosed loops and a macro: the use reads the set after them on the next round",
    "{% for b in z %}{% for a in z %}{{ user }}{% for b in z %}{% endfor %}{% for user in z %}{% endfor %}{% for x in z %}{% endfor %}{% endfor %}{% macro m(b) %}{% for b in z %}{% set user = z %}{% endmacro %}{% set user = z %}",
    "user",
    [
      "def 3 refs 0,3 variable",
      "def - refs 1 variable[declaration]",
      "def - refs 2 variable[declaration]",
      "def - refs 0,3 variable[declaration]",
    ],
  ],
  [
    "an if condition in an inner loop reads the outer else's set on the next round",
    "{% for b in z %}{% for b in z %}{% if a %}{{ request }}{% endif %}{% else %}{% set a = request %}{% set b = z %}{% endfor %}",
    "a",
    ["def 1 refs 0,1 variable", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "a loop variable set in the body stays apart from a set of its name in the else",
    "{% for user in z %}{% for x in z %}{% set x = z %}{{ x }}{% else %}{% set x = z %}",
    "x",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 1 refs 0,1,2 variable",
      "def - refs 3 variable[declaration]",
    ],
  ],
  [
    "a set in an inner loop and one in its else become one variable",
    "{% for x in z %}{% for b in z %}{% set a = z %}{% else %}{% set a = z %}",
    "a",
    ["def - refs 0,1 variable[declaration]", "def - refs 0,1 variable[declaration]"],
  ],
  [
    "sets in an inner loop and an if of the outer loop are one with the use after",
    "{% for b in z %}{% if _context %}{% for b in z %}{% set a = z %}{% endfor %}{% if _context %}{% set a = z %}{% endif %}{% else %}{% set b = a %}",
    "a",
    [
      "def - refs 0,1,2 variable[declaration]",
      "def - refs 0,1,2 variable[declaration]",
      "def 1 refs 0,1,2 variable",
    ],
  ],
  [
    "an import in an inner loop, a condition before it and the outer else's set",
    '{% for b in z %}{% for b in z %}{% if a %}{% import "f" as a %}{% endif %}{% else %}{% set a = z %}',
    "a",
    [
      "def 1 refs 0,1,2 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs 0,1,2 variable[declaration]",
    ],
  ],
  [
    "two parameters of one name are one variable, as Pebble puts both in one entry",
    "{% macro m(a, a) %}{{ a }}{% endmacro %}",
    "a",
    [
      "def - refs 0,1,2 parameter[declaration]",
      "def - refs 0,1,2 parameter[declaration]",
      "def 1 refs 0,1,2 parameter",
    ],
  ],
]

describe("cases from the third round of mutation testing", () => {
  for (const [title, text, name, expected] of PINNED_THIRD)
    test(title, () => expect(occurrences(text, name)).toEqual(expected))

  const at = (text: string, offset: number, name: string) => {
    const analysis = analyze(text)
    return scopeAt(analysis.ast, analysis.model, offset).variables.find((v) => v.name === name)
      ?.range?.start
  }

  test("before a set in a loop body, the next round's value is the last set's", () => {
    const text = "{% for x in xs %}{% set a = 1 %}{% set a = 2 %}{% endfor %}"
    expect(at(text, text.indexOf("{% set a = 1"), "a")).toBe(starts(text, "a")[1])
  })

  test("before an if in a loop body, the next round sees the if's set", () => {
    const text =
      "{% for x in xs %}{% if c %}{% set a = 1 %}{% else %}{{ 1 }}{{ 1 }}{{ 1 }}{% endif %}{% endfor %}"
    expect(at(text, text.indexOf("{% if"), "a")).toBe(starts(text, "a")[0])
  })

  test("a use from loops that have closed belongs to the loop around them", () => {
    // The import is in a later inner loop, whose scope the use never sees: it stays apart.
    const text =
      '{% for a in as %}{% set t = 0 %}{% for b in bs %}{% for c in cs %}{{ t }}{% endfor %}{% endfor %}{% for d in ds %}{% import "f" as t %}{% endfor %}{% endfor %}'
    expect(occurrences(text, "t")).toEqual([
      "def - refs 0,1 variable[declaration]",
      "def 0 refs 0,1 variable",
      "def - refs - variable[declaration,readonly]",
    ])
  })

  test("in a child template, a nested block sees its outer block's sets", () => {
    const text =
      '{% extends "p" %}{% block outer %}{% set c = 1 %}{% block inner %}{{ c }}{% endblock %}{% endblock %}'
    expect(occurrences(text, "c")).toEqual([
      "def - refs 0,1 variable[declaration]",
      "def 0 refs 0,1 variable",
    ])
  })

  test("known limit: a use in an embed reads the loop's last set, not the embed's", () => {
    // On the second round, the right-hand `x` in the embed reads what the embed's own set wrote
    // just before, since the loop's `x` exists by then. The walk gives the loop's set from the
    // round before, which Pebble reads too, only one step later. All five are one variable, so
    // references and rename are right; only go to definition picks the other set.
    const text =
      '{% for i in l %}{% embed "e" %}{% block y %}{{ x }}{% set x = x %}{% endblock %}{% endembed %}{% set x = x %}{% endfor %}'
    expect(occurrences(text, "x")).toEqual([
      "def 3 refs 0,1,2,3,4 variable",
      "def - refs 0,1,2,3,4 variable[declaration]",
      "def 3 refs 0,1,2,3,4 variable",
      "def - refs 0,1,2,3,4 variable[declaration]",
      "def 3 refs 0,1,2,3,4 variable",
    ])
  })

  test("an import in an inner loop is apart from the outer loop's, unless a use reads both", () => {
    // The inner loop's `{{ forms }}` comes after its own import, which every round puts again,
    // so it never reads the outer loop's import: two variables.
    const apart =
      '{% for user in z %}{% if forms %}{% import "f" as forms %}{% else %}{% for user in z %}{% import "f" as forms %}{{ forms }}{% endfor %}{% endif %}{% endfor %}'
    expect(occurrences(apart, "forms")).toEqual([
      "def 1 refs 0,1 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
      "def - refs - variable[declaration,readonly]",
      "def 2 refs 2,3 variable[readonly]",
    ])
    // Before the inner import, a round may read the outer loop's import or the inner one from
    // the round before: one variable.
    const tied =
      '{% for user in z %}{% if c %}{% import "f" as forms %}{% else %}{% for user in z %}{{ forms }}{% import "f" as forms %}{% endfor %}{% endif %}{% endfor %}'
    expect(occurrences(tied, "forms")).toEqual([
      "def - refs - variable[declaration,readonly]",
      "def 2 refs 0,1,2 variable[readonly]",
      "def - refs - variable[declaration,readonly]",
    ])
  })

  test("a use three loops deep resolves without hanging", () => {
    // Run apart, so that a walk that never ends fails within the time limit instead of hanging.
    const text =
      "{% for a in as %}{% for b in bs %}{% for c in cs %}{{ t }}{% endfor %}{% endfor %}{% set t = 1 %}{% endfor %}"
    const core = new URL("../../../src/core/index.ts", import.meta.url).pathname
    const script = `import { analyze, resolveVariables } from ${JSON.stringify(core)}
const a = analyze(${JSON.stringify(text)})
const r = resolveVariables(a.ast, a.model)
console.log([...r.variables.entries()].map(([e, v]) => e.range.start + ":" + v.range?.start).join(" "))`
    const run = Bun.spawnSync({ cmd: [process.execPath, "-e", script], timeout: 5000 })
    expect(run.exitCode).toBe(0)
    const use = starts(text, "t")
    expect(run.stdout.toString().trim()).toBe(`${use[0]}:${use[1]}`)
  })
})
