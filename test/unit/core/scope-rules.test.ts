import { describe, expect, test } from "bun:test"
import {
  type Analysis,
  analyze,
  ast,
  buildSpec,
  completions,
  definition,
  localReferences,
  scopeAt,
  semanticTokens,
  symbolAt,
} from "../../../src/core"
import { fc } from "../property"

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
