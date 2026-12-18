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
