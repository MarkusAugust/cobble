import { describe, expect, test } from "bun:test"
import { analyze } from "../../../src/core"
import type * as ast from "../../../src/core/ast"
import { lex } from "../../../src/core/lexer"
import { parse } from "../../../src/core/parser"
import { checkHalfTyped } from "./invariants"

const codes = (text: string) => parse(text).diagnostics.map((d) => d.code)
const first = <T extends ast.Node>(text: string) => parse(text).ast.body[0] as T
const expr = (text: string) => first<ast.PrintNode>(`{{ ${text} }}`).expr as ast.Expr

/** Compact s-expression rendering of an expression for precedence tests. */
function show(e: ast.Expr | null): string {
  if (!e) return "∅"
  switch (e.type) {
    case "Literal":
      return e.raw
    case "String":
      return e.parts
        ? `"${e.parts.map((p) => (p.kind === "text" ? p.value : `#{${show(p.expr)}}`)).join("")}"`
        : JSON.stringify(e.value)
    case "List":
      return `[${e.items.map(show).join(",")}]`
    case "Map":
      return `{${e.entries.map((en) => `${show(en.key)}:${show(en.value)}`).join(",")}}`
    case "Variable":
      return e.name
    case "Member":
      return `${show(e.object)}.${e.property.name}`
    case "Subscript":
      return `${show(e.object)}[${show(e.index)}]`
    case "Call":
      return `${show(e.callee)}(${e.args.map((a) => (a.name ? `${a.name.name}=${show(a.value)}` : show(a.value))).join(",")})`
    case "Filter":
      return `(${show(e.expr)} | ${e.name.name}${e.args.length ? `(${e.args.map((a) => show(a.value)).join(",")})` : ""})`
    case "Test":
      return `(${show(e.expr)} is${e.negated ? " not" : ""} ${e.name.name})`
    case "Unary":
      return `(${e.operator} ${show(e.operand)})`
    case "Binary":
      return `(${show(e.left)} ${e.operator} ${show(e.right)})`
    case "Ternary":
      return `(${show(e.condition)} ? ${show(e.then)} : ${show(e.else)})`
    case "Error":
      return "<error>"
  }
}

describe("expressions", () => {
  test("precedence follows CoreExtension", () => {
    expect(show(expr("1 + 2 * 3"))).toBe("(1 + (2 * 3))")
    expect(show(expr("a or b and c"))).toBe("(a or (b and c))")
    expect(show(expr("a == b and not c"))).toBe("((a == b) and (not c))")
    expect(show(expr("x | upper | abbreviate(3) ~ '!'"))).toBe(
      '(((x | upper) | abbreviate(3)) ~ "!")',
    )
    expect(show(expr("1..5 | join(', ')"))).toBe('((1 .. 5) | join(", "))')
    expect(show(expr("a is not empty and b is odd"))).toBe("((a is not empty) and (b is odd))")
    expect(show(expr("list contains 'x' or a equals b"))).toBe(
      '((list contains "x") or (a equals b))',
    )
    expect(show(expr("-a * 2"))).toBe("((- a) * 2)")
    expect(show(expr("a ? b : c ? d : e"))).toBe("(a ? b : (c ? d : e))")
    expect(show(expr("(a + b) * c"))).toBe("((a + b) * c)")
  })

  test("postfix chains and calls", () => {
    expect(show(expr("user.address.street"))).toBe("user.address.street")
    expect(show(expr("items[0].name"))).toBe("items[0].name")
    expect(show(expr('map["key"]'))).toBe('map["key"]')
    expect(show(expr("user.getName()"))).toBe("user.getName()")
    expect(show(expr("max(a, 1)"))).toBe("max(a,1)")
    expect(show(expr('date("yyyy", timeZone="UTC")'))).toBe('date("yyyy",timeZone="UTC")')
    expect(show(expr("forms.input('text', name=x)"))).toBe('forms.input("text",name=x)')
  })

  test("literals", () => {
    expect(show(expr("[1, 'a', true]"))).toBe('[1,"a",true]')
    expect(show(expr('{"k": v, "n": {"m": 1}}'))).toBe('{"k":v,"n":{"m":1}}')
    expect(show(expr("null"))).toBe("null")
    expect(show(expr("NONE"))).toBe("NONE")
    expect((expr("100L") as ast.Literal).value).toBe(100)
    expect(show(expr('"Hi #{user.name | upper}!"'))).toBe('"Hi #{(user.name | upper)}!"')
  })

  test("errors are recovered per block", () => {
    expect(codes("{{ a + }}")).toEqual(["E006"])
    expect(codes("{{ }}")).toEqual(["E006"])
    expect(codes("{{ a b }}")).toEqual(["E006"])
    expect(codes("{{ f(1 }}")).toEqual(["E006"])
    expect(codes('{{ {"a": {"b": 1}} }}')).toEqual([])
    expect(codes('{{ {"a": 1}}}')).toEqual([])
    expect(codes("{{ (a }}")).toEqual(["E006"])
    expect(codes("{{ (a }} {{ b }}")).toEqual(["E006"])
    expect(codes("{% set m = {'a': 1 %} {{ b }}")).toEqual(["E006"])
    // The lexer and the parser both flag the stray `)`; it is reported once.
    expect(codes("{{ a) }}")).toEqual(["E006"])
    expect(codes("{{ 'x' | }}")).toEqual(["E006"])
    expect(codes("{{ x is }}")).toEqual(["E006"])
    expect(codes('{{ "#{ }" }}')).toEqual(["E006"])
    const r = parse("{{ a + }} {{ b }}")
    expect(r.ast.body).toHaveLength(3)
    expect((r.ast.body[2] as ast.PrintNode).expr?.type).toBe("Variable")
    expect(codes("{{ f(a=1, 2) }}")).toEqual(["E006"])
  })
})

describe("statements", () => {
  test("if with elseif and else", () => {
    const s = first<ast.IfStatement>("{% if a %}1{% elseif b %}2{% else %}3{% endif %}")
    expect(s.type).toBe("If")
    expect(s.branches.map((b) => b.keyword)).toEqual(["if", "elseif", "else"])
    expect(s.branches.map((b) => show(b.condition))).toEqual(["a", "b", "∅"])
    expect(s.closeRange).toBeDefined()
    expect(codes("{% if a %}1{% elseif b %}2{% else %}3{% endif %}")).toEqual([])
  })

  test("if error cases", () => {
    expect(codes("{% if %}{% endif %}")).toEqual(["E006"])
    expect(codes("{% if a %}")).toEqual(["E005"])
    expect(codes("{% if a %}{% else %}{% else %}{% endif %}")).toEqual(["E003"])
    expect(codes("{% if a %}{% else %}{% elseif b %}{% endif %}")).toEqual(["E003"])
    expect(codes("{% endif %}")).toEqual(["E003"])
    expect(codes("{% else %}")).toEqual(["E003"])
  })

  test("for with else and loop body", () => {
    const s = first<ast.ForStatement>(
      "{% for u in users | sort %}{{ u }}{% else %}none{% endfor %}",
    )
    expect(s.variable?.name).toBe("u")
    expect(show(s.iterable)).toBe("(users | sort)")
    expect(s.body).toHaveLength(1)
    expect(s.elseBody).toHaveLength(1)
    expect(codes("{% for u in users %}{% endfor %}")).toEqual([])
    expect(codes("{% for u users %}{% endfor %}")).toEqual(["E006"])
    expect(codes("{% for in users %}{% endfor %}")).toEqual(["E006"])
    expect(codes("{% for u in users %}")).toEqual(["E005"])
  })

  test("nested unclosed tags are reported once each and outer end tags still match", () => {
    const r = parse("{% for u in users %}{% if u %}{% endfor %}")
    expect(r.diagnostics.map((d) => d.code)).toEqual(["E005"])
    const forStmt = r.ast.body[0] as ast.ForStatement
    expect(forStmt.closeRange).toBeDefined()
    expect((forStmt.body[0] as ast.IfStatement).closeRange).toBeUndefined()
  })

  test("block with matching and mismatching end names", () => {
    const ok = first<ast.BlockStatement>("{% block content %}x{% endblock content %}")
    expect(ok.name?.name).toBe("content")
    expect(ok.endName?.name).toBe("content")
    expect(codes('{% block "q" %}{% endblock %}')).toEqual([])
    expect(codes("{% block a %}{% endblock b %}")).toEqual(["E004"])
    expect(codes("{% block %}{% endblock %}")).toEqual(["E006"])
  })

  test("template references", () => {
    expect(show(first<ast.ExtendsStatement>('{% extends "base.peb" %}').template)).toBe(
      '"base.peb"',
    )
    expect(show(first<ast.ExtendsStatement>("{% extends a ? 'x' : 'y' %}").template)).toBe(
      '(a ? "x" : "y")',
    )
    const inc = first<ast.IncludeStatement>('{% include "f.peb" with {"a": 1} %}')
    expect(show(inc.with ?? null)).toBe('{"a":1}')
    const imp = first<ast.ImportStatement>('{% import "forms.peb" as forms %}')
    expect(imp.alias?.name).toBe("forms")
    const from = first<ast.FromStatement>("{% from 'forms.peb' import input as field, textarea %}")
    expect(from.names.map((n) => `${n.name.name}${n.alias ? `->${n.alias.name}` : ""}`)).toEqual([
      "input->field",
      "textarea",
    ])
    expect(codes("{% extends %}")).toEqual(["E006"])
    expect(codes("{% from 'x' import %}")).toEqual(["E006"])
    expect(codes("{% include 'x' with %}")).toEqual(["E006"])
  })

  test("embed only allows blocks", () => {
    expect(codes('{% embed "c.peb" %}{% block a %}{% endblock %}{% endembed %}')).toEqual([])
    expect(codes('{% embed "c.peb" %}\n  {% block a %}{% endblock %}\n{% endembed %}')).toEqual([])
    expect(codes('{% embed "c.peb" %}text{% endembed %}')).toEqual(["E007"])
    expect(codes('{% embed "c.peb" with {"t": 1} %}{{ x }}{% endembed %}')).toEqual(["E007"])
  })

  test("macro", () => {
    const m = first<ast.MacroStatement>(
      '{% macro input(type="text", name, value) %}x{% endmacro %}',
    )
    expect(m.name?.name).toBe("input")
    expect(m.params.map((p) => `${p.name.name}${p.default ? `=${show(p.default)}` : ""}`)).toEqual([
      'type="text"',
      "name",
      "value",
    ])
    expect(codes("{% macro %}{% endmacro %}")).toEqual(["E006"])
    expect(codes("{% macro a %}{% endmacro %}")).toEqual(["E006"])
    expect(codes("{% macro a( %}{% endmacro %}")).toEqual(["E006"])
    expect(codes("{% macro a(b c) %}{% endmacro %}")).toEqual(["E006"])
  })

  test("set, filter, autoescape, cache, parallel, flush, verbatim", () => {
    const s = first<ast.SetStatement>("{% set total = price * 2 %}")
    expect(s.name?.name).toBe("total")
    expect(show(s.value)).toBe("(price * 2)")
    expect(codes("{% set x %}")).toEqual(["E006"])
    expect(codes("{% set = 1 %}")).toEqual(["E006"])

    const f = first<ast.FilterStatement>('{% filter upper | escape("js") %}x{% endfilter %}')
    expect(f.filters.map((x) => x.name.name)).toEqual(["upper", "escape"])
    expect(f.filters[1].args).toHaveLength(1)
    expect(codes("{% filter %}{% endfilter %}")).toEqual(["E006"])

    expect(
      first<ast.AutoescapeStatement>("{% autoescape %}{% endautoescape %}").strategy,
    ).toBeNull()
    expect(
      show(first<ast.AutoescapeStatement>('{% autoescape "js" %}{% endautoescape %}').strategy),
    ).toBe('"js"')
    expect(show(first<ast.CacheStatement>('{% cache "k" %}{% endcache %}').key)).toBe('"k"')
    expect(codes("{% cache %}{% endcache %}")).toEqual(["E006"])
    expect(first<ast.ParallelStatement>("{% parallel %}x{% endparallel %}").body).toHaveLength(1)
    expect(first<ast.FlushStatement>("{% flush %}").type).toBe("Flush")
    expect(codes("{% flush now %}")).toEqual(["E006"])

    const v = first<ast.VerbatimStatement>("{% verbatim %}{{ x }}{% endverbatim %}")
    expect(v.text).toBe("{{ x }}")
    expect(v.closeRange).toBeDefined()
    expect(codes("{% verbatim %}x")).toEqual(["E001"])
    expect(codes("{% endverbatim %}")).toEqual(["E003"])
  })

  test("unknown tags", () => {
    expect(codes("{% custom 1 %}")).toEqual(["E002"])
    expect(parse("{% custom 1 %}", { customTags: ["custom"] }).diagnostics).toEqual([])
    expect(first<ast.UnknownStatement>("{% custom 1 %}").tag).toBe("custom")
    expect(codes("{% %}")).toEqual(["E006"])
    expect(codes("{% 1 %}")).toEqual(["E006"])
  })

  test("ranges cover the right text", () => {
    const text = "a {% if x %}{{ y }}{% endif %} b"
    const s = parse(text).ast.body[1] as ast.IfStatement
    expect(text.slice(s.range.start, s.range.end)).toBe("{% if x %}{{ y }}{% endif %}")
    expect(text.slice(s.openRange.start, s.openRange.end)).toBe("{% if x %}")
    expect(text.slice(s.closeRange!.start, s.closeRange!.end)).toBe("{% endif %}")
    expect(text.slice(s.tagRange.start, s.tagRange.end)).toBe("if")
    const p = s.branches[0].body[0] as ast.PrintNode
    expect(text.slice(p.range.start, p.range.end)).toBe("{{ y }}")
  })

  test("spec example parses without diagnostics", async () => {
    const text = await Bun.file(`${import.meta.dir}/../../grammar/fixtures/spec-example.peb`).text()
    expect(parse(text).diagnostics).toEqual([])
  })

  test("an unexpected character is reported once, by the lexer", () => {
    expect(parse("{{ 😀 }}").diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([
      ["E006", 3, 5],
    ])
    expect(codes("{{ a $ b }}")).toEqual(["E006"])
    expect(codes("{% set x = $ %}")).toEqual(["E006"])
  })

  test("an error at the end of the text stays inside the text", () => {
    const r = parse("{{ a ~")
    expect(r.diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([
      ["E001", 0, 2],
      ["E006", 6, 6],
    ])
    const print = r.ast.body[0] as ast.PrintNode
    expect(print.range).toEqual({ start: 0, end: 6 })
    expect(print.expr).toEqual({
      type: "Error",
      range: { start: 6, end: 6 },
    })
  })

  test("nesting deeper than the limit is reported instead of overflowing the stack", () => {
    const deep = [
      `{{ ${"(".repeat(20000)}x${")".repeat(20000)} }}`,
      `{{ ${"not ".repeat(20000)}x }}`,
      `{{ x${" ~ a".repeat(20000)} }}`,
      `{{ x${".b".repeat(20000)} }}`,
      `{{ x${" | upper".repeat(20000)} }}`,
      `{{ ${"{ ".repeat(20000)}`,
      `${"{% if a %}".repeat(20000)}x${"{% endif %}".repeat(20000)}`,
    ]
    for (const text of deep) expect(codes(text)).toContain("E008")
    const limit = `${"{% if a %}".repeat(500)}x${"{% endif %}".repeat(500)}`
    expect(codes(limit)).toEqual([])
  })

  test("html around pebble is plain text", () => {
    const r = parse("<div>{{ a }}</div>")
    expect(r.ast.body.map((n) => n.type)).toEqual(["Text", "Print", "Text"])
  })
})

describe("a string whose closing quote is missing, before HTML", () => {
  const BODY = "{% block content %}{{ user.name }}{% endblock %}"
  /** The tag with the unclosed string, and the HTML that comes after it. */
  const CASES: [string, string][] = [
    ['<p>{{ "abc }}</p>', `<a href="/x">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<a href="/search?q=pebble&page=2">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<a href="https://example.com/a/b">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<img src="/img/logo.png" alt="">${BODY}`],
    ['<p>{{ "abc }}</p>', `<a href="/x" class="nav-link active">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<div class="card x-y">${BODY}</div>`],
    ['<p>{{ "abc }}</p>', `<div id="main">${BODY}</div>`],
    ['<p>{{ "abc }}</p>', `<p style="color: red; margin: 0">${BODY}</p>`],
    ['<p>{{ "abc }}</p>', `<div data-user-id="42">${BODY}</div>`],
    ['<p>{{ "abc }}</p>', `<button data-on-click="$count = $count + 1">${BODY}</button>`],
    ['<p>{{ "abc }}</p>', `<form action="/save" method="post">${BODY}</form>`],
    ['<p>{{ "abc }}</p>', `<a href="/">Home</a>${BODY}`],
    ['<p>{{ "abc }}</p>', `<a href=".">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<a href="#top">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<a href="/u/{{ user.id }}">${BODY}</a>`],
    ['<p>{{ "abc }}</p>', `<input value="{{ v }}">${BODY}`],
    ['<p>{{ "abc }}</p>', `<a href="/a">1</a>\n<a href="/b">2</a>\n${BODY}`],
    ['<p>{{ user.name | default("n/a }}</p>', `<a href="/x">${BODY}</a>`],
    ["<p>{{ 'abc }}</p>", `<p>Don't stop</p>${BODY}`],
    ["<p>{{ 'abc }}</p>", `<a href='/x'>${BODY}</a>`],
    ["<p>{{ 'abc }}</p>", `<p>It's '/x' or '-1'</p>${BODY}`],
    ['{% include "x %}', `<a href="/x">${BODY}</a>`],
    ['{% include "x %}', `<a href="/search?q=1&page=2">${BODY}</a>`],
    ["{% include 'x %}", `<a href='/x'>${BODY}</a>`],
    ['{% set label = "x %}', `<a href="/x" title="Next">${BODY}</a>`],
  ]

  for (const [head, html] of CASES) {
    test(`${head}${html.replace(BODY, "…")}`, () => {
      const r = parse(head + html)
      // The tag with the string ends at its delimiter, and nothing after it is reported.
      expect(r.diagnostics.filter((d) => d.start >= head.length)).toEqual([])
      expect(r.diagnostics.map((d) => d.code)).toContain("E001")
      const block = r.ast.body.find((n): n is ast.BlockStatement => n.type === "Block")
      expect(block?.name?.name).toBe("content")
      expect(block?.range.start).toBe(head.length + html.indexOf(BODY))
    })
  }

  /** Tags whose valid strings contain the close delimiter, as front-end templates have them. */
  const MANY_DELIMITERS: [string, string][] = [
    [
      "a list of 40 Vue snippets",
      `{{ [${Array.from({ length: 40 }, (_, i) => `"{{ item${i} }}"`).join(", ")}] | join("") }}\n`,
    ],
    [
      "a map of 30 messages",
      `{{ {\n${Array.from({ length: 30 }, (_, i) => `  "msg${i}": "Hello {{name}}, you have {{count}} new messages"`).join(",\n")}\n} | json_encode }}\n`,
    ],
    [
      "a set with 60 statements in strings",
      `{% set m = {${Array.from({ length: 60 }, (_, i) => `"k${i}": "{% x %}"`).join(", ")}} %}\n`,
    ],
  ]
  for (const [label, prefix] of MANY_DELIMITERS) {
    for (const html of [`</p>${BODY}`, `</p><a href="/x">${BODY}</a>`]) {
      test(`recovery still works after ${label}, before ${JSON.stringify(html.slice(0, 16))}`, () => {
        const head = '<p>{{ "abc }}'
        const r = parse(prefix + head + html)
        expect(r.diagnostics.map((d) => [d.code, d.start])).toEqual([["E001", prefix.length + 6]])
        const block = r.ast.body.find((n): n is ast.BlockStatement => n.type === "Block")
        expect(block?.range.start).toBe(prefix.length + head.length + html.indexOf(BODY))
      })
    }
  }

  test("a valid string that contains the delimiter stays whole while the rest is half typed", () => {
    for (const text of [
      '{{ "}}" | }}',
      '{% set x = "%}" | %}',
      '{{ "}}" ~ user. }}',
      '{{ "}}" ~ }}',
      '{{ "}}" is }}',
      '{{ "}}" is not }}',
      '{% include "a %}" with %}',
      '{% import "a %}" as %}',
      '{% if "a %}" == %}{% endif %}',
      '{{ f("}}", }}',
      '{{ f("}}", a = }}',
    ]) {
      const r = parse(text)
      expect(
        r.tokens.filter((t) => t.kind === "string" && t.unterminated),
        text,
      ).toEqual([])
      expect(
        r.diagnostics.map((d) => d.code),
        text,
      ).toEqual(["E006"])
    }
  })

  test("a string is kept before syntax that the parser rejects but that reads as an expression", () => {
    for (const text of [
      '{% include "a %}" with {"k": 1} only %}',
      '{{ "a }}" ?: "b" }}',
      '{{ "a }}" ~ list.0 }}',
      '{{ "a }}" ~ x.contains("b") }}',
    ]) {
      const r = parse(text)
      expect(
        r.tokens.filter((t) => t.kind === "string" && t.unterminated),
        text,
      ).toEqual([])
      expect(
        r.diagnostics.map((d) => d.code),
        text,
      ).not.toContain("E001")
    }
  })

  /**
   * After a string that contains its tag's close delimiter, whether the string is kept (true) or
   * cut at the delimiter (false), for each kind of token the rest of the tag may go on with.
   */
  const TAILS: [string, boolean][] = [
    // Right after the string: an operator, a filter, a test, a property, a subscript, the end.
    ['{{ "a }}" }}', true],
    ['{{ "a }}" ~ b }}', true],
    ['{{ "a }}" not b }}', false],
    ['{{ "a }}" | upper }}', true],
    ['{{ "a }}" | 1 }}', false],
    ['{{ "a }}" | "b" }}', false],
    ['{{ "a }}" is empty }}', true],
    ['{{ "a }}" is not empty }}', true],
    ['{{ "a }}" is 1 }}', false],
    ['{{ "a }}" is not 1 }}', false],
    ['{{ "a }}" ~ b.c }}', true],
    ['{{ "a }}" ~ list.0 }}', true],
    ['{{ "a }}" ~ x.contains(y) }}', true],
    ['{{ "a }}" ~ x.+ }}', false],
    ['{{ "a }}".("b") }}', false],
    ['{{ "a }}" . "b" }}', false],
    ['{{ "a }}"[0] }}', true],
    ['{{ "a }}" ~ f(1) }}', true],
    ['{{ "a }}" (b) }}', false],
    ['{{ "a }}" ~ 1(2) }}', false],
    ['{{ "a }}" ~ (b)(c) }}', false],
    ['{{ f("a }}") }}', true],
    ['{{ ["a }}"] }}', true],
    ['{{ "a }}" ~ f(1] }}', false],
    ['{{ "a }}" ~ [1) }}', false],
    ['{{ f("a }}", b) }}', true],
    ['{{ {"a }}": b} }}', true],
    ['{{ "a }}" ? b : c }}', true],
    ['{{ f("a }}", x = 1) }}', true],
    ['{{ "a }}" = 1 }}', false],
    ['{{ "a }}" b }}', false],
    ['{{ "a }}" 1 }}', false],
    ['{{ "a }}" "b" }}', false],
    ['{{ "a }}" $ }}', false],
    ['{{ "a }}" { }}', false],
    // Where an operand is expected: unary operators, brackets, empty brackets.
    ['{{ "a }}" ~ -b }}', true],
    ['{{ "a }}" and not b }}', true],
    ['{{ "a }}" ~ (b) }}', true],
    ['{{ "a }}" ~ [b, c][0] }}', true],
    ['{{ "a }}" ~ {"k": b} }}', true],
    // In `{% %}`, `%}` ends the tag also in a map, as while typing `{"k": 1 %}`.
    ['{% set x = "a %}" ~ {"k": 1 %}', true],
    // In a map, `}}` closes two maps, not the tag.
    ['{{ "a }}" ~ {"k": {"j": 1}} }}', true],
    ['{{ "a }}" ~ {"k": {"j": 1}} b }}', false],
    ['{{ "a }}" ~ f() ~ [] ~ {} }}', true],
    ['{{ "a }}" ~ (] }}', false],
    ['{{ "a }}" , . }}', false],
    ['{{ "a }}" ~ * b }}', false],
    ['{{ "a }}" ?: b }}', true],
    ['{{ "a }}" ~ : }}', false],
    // Half typed: the tag may end where an operand or a name is still missing, or in a bracket.
    ['{{ "a }}" ~ }}', true],
    ['{{ "a }}" | }}', true],
    ['{{ "a }}" ~ b. }}', true],
    ['{{ "a }}" ~ (b }}', true],
    ['{{ "a }}" ~ f(b, }}', true],
    // Not before another tag starts, nor at the end of the text.
    ['{{ "a }}" ~ {{ b }}', false],
    ['{{ "a }}" ~ {{ b }} }}', false],
    ['{{ "a }}" ~ b {% if c %}{% endif %}', false],
    ['{{ "a }}" ~ b', false],
    // Tag words belong in `{% %}` tags, and a custom tag takes any tokens.
    ['{{ "a }}" as b }}', false],
    ['{{ "a }}" with b }}', false],
    ['{{ "a }}" import b }}', false],
    ['{% import "a %}" as b %}', true],
    ['{% from "a %}" import b as c, d %}', true],
    ['{% include "a %}" with {"k": 1} only %}', true],
    ['{% include "a %}" foo %}', false],
    ['{% include "a %}" with b c %}', false],
    ['{% mytag "a %}" b 1 "c" ) %}', true],
    ['{% mytag "a %}" b {{ c }}', false],
  ]
  for (const [text, kept] of TAILS) {
    test(`${kept ? "keeps" : "cuts"} the string in ${text}`, () => {
      const r = parse(text, { customTags: ["mytag"] })
      expect(r.tokens.find((t) => t.kind === "string")?.unterminated ?? false).toBe(!kept)
    })
  }

  test("what is learnt about a string is only reused in a tag with the same close delimiter", () => {
    // The first string is cut, and the escaped quote in it is where a later string starts.
    const nodes = (text: string, options = {}) => {
      const r = parse(text, options)
      return [
        ...r.ast.body.filter((n) => n.type !== "Text").map((n) => `${n.type} ${n.range.start}`),
        ...r.diagnostics.map((d) => `${d.code} ${d.start}`),
      ]
    }
    expect(nodes('{{ "a }} {% import \\"b %} " as y %}')).toEqual([
      "Print 0",
      "Import 9",
      "E001 3",
      "E006 19",
    ])
    expect(nodes('{% set x = "a %} {{ \\"b }} " | upper }}')).toEqual([
      "Set 0",
      "Print 17",
      "E001 11",
      "E006 20",
    ])
    expect(nodes('{% set x = "a %} {% mytag \\"b %} " zzz %}', { customTags: ["mytag"] })).toEqual([
      "Set 0",
      "Unknown 17",
      "E001 11",
      "E006 26",
    ])
  })

  test("reading the rest of a tag leaves no diagnostics behind", () => {
    expect(parse('{{ "a }}" ~ "#{ $ }" }}').diagnostics.map((d) => [d.code, d.start])).toEqual([
      ["E006", 16],
    ])
    // Reading the rest nests one level deeper than lexing it, so only that read reaches E008.
    const deep = `{{ "a }}" ~ ${'"#{ '.repeat(500)}x${' }"'.repeat(500)} }}`
    expect(lex(deep).diagnostics).toEqual([])
  })

  test("the known case is reported exactly", () => {
    const r = parse(`<p>{{ "abc }}</p><a href="/x">${BODY}</a>`)
    expect(r.diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([["E001", 6, 7]])
  })

  test("a valid string that contains the close delimiter stays one string", () => {
    for (const [text, value] of [
      ['{{ "a }} b" }}', "a }} b"],
      ["{{ 'x %} y' | upper }}", "x %} y"],
      ['{{ "a }}" | default("b") | upper }}', "a }}"],
      ['{{ "a }}" is not empty }}', "a }}"],
      ['{{ "a }}" ? "b" : "c" }}', "a }}"],
      ['{{ "a }}" ~ x.y(1)[0] ~ "/" }}', "a }}"],
      ['{{ "a }}" .. "b" }}', "a }}"],
      ['{{ f("x }}", y = "z") }}', "x }}"],
      ['{{ ["a }}", -1][0] }}', "a }}"],
      ['{{ {"k": "a }}"}["k"] }}', "a }}"],
      ['{{ {"a }}": 1} }}', "a }}"],
      ['{{ "a }}" ~ "#{ "b" ~ c }" }}', "a }}"],
      ['{{- "a }}" -}}', "a }}"],
      ['{% include "a %}" with {"k": "v }}"} %}', "a %}"],
      ['{{ "a }}" | f(x.y) ~ g()[0] }}', "a }}"],
      ['{{ "a }}" ~ f() ~ [] ~ {} }}', "a }}"],
      ['{% import "a %}" as m %}', "a %}"],
      ['{% from "a %}" import x as y, z %}', "a %}"],
      ['{% set x = "a %}" ~ (b) %}', "a %}"],
      ['{% if "a %}" equals b %}{% endif %}', "a %}"],
      ['{% macro m(a = "x %}") %}{% endmacro %}', "x %}"],
      ['{% block "a %}" %}{% endblock %}', "a %}"],
    ]) {
      const r = parse(text)
      expect(r.diagnostics, text).toEqual([])
      const strings = r.tokens.filter((t) => t.kind === "string").map((t) => t.value)
      expect(strings, text).toContain(value)
    }
  })
})

describe("a tag whose close delimiter is missing", () => {
  const LAYOUT = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>{% block pageTitle %}Home{% endblock %}</title>
  <link rel="stylesheet" href="/css/site.css?v=2">
</head>
<body class="page {{ bodyClass }}">
  <nav><a href="/" class="nav-link">Don't miss</a></nav>
  {% if user %}
    <p data-on-click="$open = !$open">{{ user.name | upper }}</p>
  {% endif %}
  <form action="/search" method="get">
    {% for item in items %}<input name="q" value="{{ item }}">{% endfor %}
  </form>
  {% block content %}{% include "footer.peb" with {"year": 2026} %}{% endblock %}
</body>
</html>
`
  const POINTS: [string, number][] = [
    ["the start", 0],
    ["the head", LAYOUT.indexOf("  <meta")],
    ["a paragraph", LAYOUT.indexOf("{{ user.name")],
    ["the form", LAYOUT.indexOf("    {% for")],
    ["the content block", LAYOUT.indexOf("{% include")],
    ["the end of a line", LAYOUT.indexOf("\n  <link")],
  ]
  const FRAGMENTS = [
    "{{",
    "{{ ",
    "{%",
    "{%- ",
    "{{ x.",
    "{{ x |",
    '{{ f("',
    '{{ user.email | lower | default("',
    "{{ '",
    "{% if a",
    "{% if a and",
    '{% include "x',
    "{% for i in",
    "{% endif",
    "{% block b",
    "{% set x = [",
    "{% set x = {",
    '{{ "Hei #{',
    '{{ "Hei #',
    '{{ "Hei #{ x',
    "{{ 'Hei #{",
    '{{ order.total is null ? "-" : order.total | numberformat("#',
  ]
  for (const [where, offset] of POINTS) {
    for (const fragment of FRAGMENTS) {
      test(`${JSON.stringify(fragment)} typed at ${where}`, () => {
        checkHalfTyped(LAYOUT, offset, fragment)
      })
    }
  }

  test("a print typed inside 150 nested ifs leaves them closed", () => {
    const template = `${"{% if a %}".repeat(150)}x${"{% endif %}".repeat(150)}`
    checkHalfTyped(template, 150 * 10, "{{")
    expect(codes(`${"{% if a %}".repeat(150)}{{x${"{% endif %}".repeat(150)}`)).toEqual(["E001"])
  })

  test("a print typed at the top of a macro file keeps the macros", () => {
    const template =
      '{% macro input(name, value="") %}<input name="{{ name }}" value="{{ value }}">{% endmacro %}\n' +
      "{% macro label(text) %}<label>{{ text }}</label>{% endmacro %}\n"
    checkHalfTyped(template, 0, "{{")
    const r = parse(`{{${template}`)
    expect(r.ast.body.filter((n) => n.type === "Macro")).toHaveLength(2)
  })

  test("the unclosed tag is reported on its own opening delimiter and ends before the next tag", () => {
    const oneLine = "<p>{{ user. </p>{% block b %}{{ x }}{% endblock %}"
    const r = parse(oneLine)
    expect(r.diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([
      ["E001", 3, 5],
      ["E006", 12, 13],
    ])
    expect(r.ast.body.map((n) => n.type)).toEqual(["Text", "Print", "Block"])
    expect(r.ast.body[1].range).toEqual({ start: 3, end: oneLine.indexOf("{% block") })
    // When the next tag is on a later line, the unclosed one ends on its own line.
    const lines = "<p>{{ user. \n</p>{% block b %}{{ x }}{% endblock %}"
    const l = parse(lines)
    expect(l.diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([
      ["E001", 3, 5],
      ["E006", 12, 12],
    ])
    expect(l.ast.body.map((n) => n.type)).toEqual(["Text", "Print", "Text", "Block"])
    expect(l.ast.body[1].range).toEqual({ start: 3, end: 12 })
  })

  test("a brace typed right before a tag belongs to the unclosed tag", () => {
    for (const [fragment, next] of [
      ["{% set x = {", "{{ y }}"],
      ["{{ {", "{% if a %}{% endif %}"],
      ["{{ {", "{# c #}"],
    ]) {
      checkHalfTyped(next, 0, fragment)
      expect(parse(fragment + next).ast.body[1]?.range.start).toBe(fragment.length)
    }
  })

  test("an interpolation left open ends where its tag does", () => {
    for (const [fragment, next] of [
      ['{{ "Hei #{', '">\n  {% block cardBody %}{% endblock %}'],
      ['{{ "Hei #{', "{% if a %}{% endif %}"],
      ['{{ "Hei #', "{{ y }}"],
      ['{{ "Hei #{ x', " }}\n{% if a %}{% else %}{% endif %}"],
      ['{{ "#{ "a', " }}\n{% if a %}{% else %}{% endif %}"],
    ]) {
      checkHalfTyped(next, 0, fragment)
    }
    // `#{#` is an interpolation being typed, unless a comment closes on its line.
    for (const [before, fragment, after] of [
      ['<a href="', '{{ "Hei #{', '#top"\n   class="x">\n{% if a %}{% else %}{% endif %}'],
      ["<style>a { color: ", '{{ "Hei #{', "#b00020; }\n</style>\n{% block b %}{% endblock %}"],
      ["<p>", '{{ "Hei #', "{# note #}\n{% if a %}{% else %}{% endif %}"],
    ]) {
      checkHalfTyped(before + after, before.length, fragment)
    }
    expect(codes('{{ "#{ x }}" }}')).toEqual([])
    expect(codes('{{ "#{ {"a": 1}}}" }}')).toEqual([])
  })

  test("errors in a tag left open stay on its own line", () => {
    for (const [line, next] of [
      ['<label>{% include "f.peb" %} {% include ', '\n  {{ field("email") }}'],
      ['{{ order.total is null ? "-" : order.total | numberformat("#', "\n<p>{{ x }}</p>"],
      ["{{ user.", "\n\n  {% if a %}{% endif %}"],
      ["{% if a and", "  \n{% if b %}{% endif %}"],
    ]) {
      const r = parse(line + next)
      expect(
        r.diagnostics.filter((d) => d.end > line.length + (/^ +/.exec(next)?.[0].length ?? 0)),
        line,
      ).toEqual([])
    }
  })

  test("a tag left open declares nothing", () => {
    for (const fragment of ["{% set ", '{% import "forms.peb" as ', '{% from "f.peb" import ']) {
      const text = `<section class="${fragment}orders">\n{% for o in orders %}{% endfor %}`
      const a = analyze(text)
      expect(a.model.sets, fragment).toEqual([])
      expect(a.model.imports, fragment).toEqual([])
    }
    expect(analyze('{% extends "base.peb').model.extends).toBeFalsy()
  })

  test("a valid string with a tag in it stays whole while its tag is half typed", () => {
    for (const text of [
      '{{ "{{" ~ name\n<p>{{ x }}</p>',
      '{{ "{{ x }}" ~ y\n{% if a %}{% endif %}',
      "{% set t = '{% if a %}' ~ y\n  <p>{% if a %}{% endif %}</p>",
    ]) {
      const r = parse(text)
      expect(
        r.tokens.filter((t) => t.kind === "string" && t.unterminated),
        text,
      ).toEqual([])
      expect(
        r.diagnostics.map((d) => d.code),
        text,
      ).toEqual(["E001"])
    }
    // A string whose first delimiter is its tag's own close is still cut: that is the stray quote
    // in `{{ "abc }}</p><a href="/x">`. So is one that reaches another tag on its own line.
    for (const text of [
      '{{ "}}" | \n<p>{{ x }}</p>',
      '{{ "{{" ~ name <p>{{ x }}</p>',
      // The line break here is in a string in the rest of the tag, which is HTML.
      '<a class="{%x">{{ a }}{% if b %} <i class="c" title="d">*</i>{% endif %}\n<b id="e{{ f }}">',
      // A custom tag takes any tokens, so HTML after a `{%` typed before it never ends one.
      '<input value="x"\n{%   class="i{% if b %} j{% endif %}"\n  data-x="y" {{ z }}>',
    ]) {
      expect(parse(text).tokens.find((t) => t.kind === "string")?.unterminated, text).toBe(true)
    }
  })

  test("an interpolation left open before tags in attribute values", () => {
    checkHalfTyped(
      '<a class="{% if b %}c{% endif %}">x</a>\n{% block b %}{% endblock %}',
      0,
      '{% set a = "x #{y',
    )
    checkHalfTyped(
      '\n<a class="{% if b %}c{% endif %}">x</a>\n{% block b %}{% endblock %}',
      0,
      '{% set a = "x #{y',
    )
  })

  test("an end tag without its `%}` closes its block when no later end tag would", () => {
    const ifText = "{% if a %}\n  <p>x</p>\n{% endif"
    const r = parse(ifText)
    expect(r.diagnostics.map((d) => d.code)).toEqual(["E001"])
    expect((r.ast.body[0] as ast.IfStatement).closeRange).toEqual({
      start: ifText.indexOf("{% endif"),
      end: ifText.length,
    })
    const block = parse("{% block content %}x{% endblock content").ast.body[0] as ast.BlockStatement
    expect(block.endName?.name).toBe("content")
    const list = parse(
      "<ul>{% for i in x %}\n<li></li>\n{% endfor\n</ul>\n{% block b %}{% endblock %}",
    )
    expect(list.diagnostics.map((d) => d.code)).toEqual(["E001"])
    expect(list.ast.body.map((n) => n.type)).toEqual(["Text", "For", "Text", "Block"])
    // A later end tag with its `%}` closes the block, and the one being typed is inert.
    const typed = parse("{% if a %}x{% endif\ny{% endif %}")
    expect(typed.diagnostics.map((d) => d.code)).toEqual(["E001"])
    expect(typed.ast.body.map((n) => n.type)).toEqual(["If"])
    expect((typed.ast.body[0] as ast.IfStatement).closeRange?.start).toBe(21)
    // So is one inside a nested block of the same kind that a later end tag closes.
    expect(codes("{% if a %}{% if b %}x{% endif\n{% endif %}{% endif %}")).toEqual(["E001"])
    // A stray end tag being typed is reported where it is, without closing anything.
    expect(codes("<p>{% endif\n</p>")).toEqual(["E001", "E003"])
  })

  test("a comment ends an unclosed tag too", () => {
    checkHalfTyped("<p>{# note #}</p>{% block b %}{% endblock %}", 3, "{{ x.")
    expect(parse("{{ x.{# note #}").ast.body.map((n) => n.type)).toEqual(["Print", "Comment"])
  })

  test("a statement whose `%}` is missing neither opens nor closes a block", () => {
    expect(codes("{% if a\n<p>{% block b %}{% endblock %}")).toEqual(["E001"])
    expect(parse("{% if a\n{% block b %}{% endblock %}").ast.body.map((n) => n.type)).toEqual([
      "Unknown",
      "Text",
      "Block",
    ])
    expect(codes("{% if a %}x{% endif\n{% endif %}")).toEqual(["E001"])
  })

  test("a string that runs into the next tag ends before it, at its line break if it has one", () => {
    const text = '{{ f("<p>\n{% block b %}{{ x }}{% endblock %}<a href="/x">'
    const r = parse(text)
    expect(r.tokens[3]).toMatchObject({ kind: "string", value: "<p>", unterminated: true })
    expect(r.diagnostics.every((d) => d.end <= text.indexOf("\n"))).toBe(true)
    expect(r.ast.body.map((n) => n.type)).toEqual(["Print", "Text", "Block", "Text"])
    const oneLine = parse('{{ f("<p>{% block b %}{% endblock %}')
    expect(oneLine.tokens[3]).toMatchObject({ kind: "string", value: "<p>", unterminated: true })
    expect(oneLine.ast.body.map((n) => n.type)).toEqual(["Print", "Block"])
  })

  test("valid strings that contain a tag's opening delimiter stay whole", () => {
    for (const [text, value] of [
      ['{{ "{{ x }}" }}', "{{ x }}"],
      ['{{ "{{" ~ x ~ "}}" }}', "{{"],
      ["{% set tpl = '{% if a %}{{ b }}{% endif %}' %}", "{% if a %}{{ b }}{% endif %}"],
      ['{{ "{# not a comment #}" | upper }}', "{# not a comment #}"],
      ['{% mytag "{{ x }}" foo %}', "{{ x }}"],
      ['{{ {"k": "{% x %}"} }}', "{% x %}"],
    ]) {
      const r = parse(text, { customTags: ["mytag"] })
      expect(r.diagnostics, text).toEqual([])
      expect(
        r.tokens.filter((t) => t.kind === "string").map((t) => t.value),
        text,
      ).toContain(value)
    }
  })

  test("braces of maps stay maps", () => {
    for (const text of [
      '{{ {"a": {"b": 1}} }}',
      '{{ { "a": 1 }["a"] }}',
      '{% set m = {"a": {}} %}',
    ]) {
      expect(codes(text), text).toEqual([])
    }
  })
})
