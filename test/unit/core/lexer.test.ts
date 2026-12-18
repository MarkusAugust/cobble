import { describe, expect, test } from "bun:test"
import { lex } from "../../../src/core/lexer"

const kinds = (text: string) => lex(text).tokens.map((t) => `${t.kind}:${t.value}`)

describe("lexer", () => {
  test("plain text only", () => {
    expect(kinds("hello")).toEqual(["text:hello", "eof:"])
  })

  test("print block with variable and filter", () => {
    expect(kinds("a {{ user.name | upper }} b")).toEqual([
      "text:a ",
      "printOpen:{{",
      "name:user",
      "punctuation:.",
      "name:name",
      "operator:|",
      "name:upper",
      "printClose:}}",
      "text: b",
      "eof:",
    ])
  })

  test("whitespace control flags", () => {
    const { tokens } = lex("{{- x -}}{%- if y -%}")
    expect(tokens[0]).toMatchObject({ kind: "printOpen", value: "{{-", trim: true })
    expect(tokens[2]).toMatchObject({ kind: "printClose", value: "-}}", trim: true })
    expect(tokens[3]).toMatchObject({ kind: "executeOpen", trim: true })
    expect(tokens[6]).toMatchObject({ kind: "executeClose", trim: true })
    expect(lex("{{ x }}").tokens[0].trim).toBe(false)
  })

  test("minus before close is trim, not subtraction", () => {
    expect(kinds("{{ a - b -}}")).toEqual([
      "printOpen:{{",
      "name:a",
      "operator:-",
      "name:b",
      "printClose:-}}",
      "eof:",
    ])
  })

  test("comments", () => {
    expect(kinds("{# hi {{ x }} #}")).toEqual([
      "commentOpen:{#",
      "commentText: hi {{ x }} ",
      "commentClose:#}",
      "eof:",
    ])
    const r = lex("{# open")
    expect(r.diagnostics[0].code).toBe("E001")
  })

  test("operators, longest match first and word boundaries", () => {
    expect(kinds("{{ a is not b }}").slice(1, -2)).toEqual(["name:a", "operator:is not", "name:b"])
    expect(kinds("{{ a is  not b }}")[2]).toBe("operator:is not")
    expect(kinds("{{ island or orders }}").slice(1, -2)).toEqual([
      "name:island",
      "operator:or",
      "name:orders",
    ])
    expect(
      kinds("{{ a <= b >= c == d != e .. f ~ g }}").filter((k) => k.startsWith("operator")),
    ).toEqual([
      "operator:<=",
      "operator:>=",
      "operator:==",
      "operator:!=",
      "operator:..",
      "operator:~",
    ])
    expect(
      kinds("{{ not x and y contains z equals w }}").filter((k) => k.startsWith("operator")),
    ).toEqual(["operator:not", "operator:and", "operator:contains", "operator:equals"])
  })

  test("numbers and longs", () => {
    expect(kinds("{{ 42 3.14 100L }}").slice(1, -2)).toEqual([
      "number:42",
      "number:3.14",
      "number:100L",
    ])
  })

  test("unicode identifiers", () => {
    expect(kinds("{{ blåbær_1 }}")[1]).toBe("name:blåbær_1")
  })

  test("punctuation", () => {
    expect(
      kinds("{{ f(a, b)[0].c ? {k: 1} : [] }}")
        .filter((k) => k.startsWith("punctuation"))
        .map((k) => k.slice(12)),
    ).toEqual(["(", ",", ")", "[", "]", ".", "?", "{", ":", "}", ":", "[", "]"])
  })

  test("closing delimiter is only recognised outside brackets, like Pebble", () => {
    const r = lex('{{ {"a": {"b": 1}}}}')
    expect(r.tokens.map((t) => t.kind)).toContain("printClose")
    expect(r.diagnostics).toEqual([])
    expect(lex("{{ a) }}").diagnostics[0].code).toBe("E006")
  })

  test("single-quoted strings are plain, double-quoted support interpolation", () => {
    const single = lex("{{ 'a #{b} \\' c' }}").tokens[1]
    expect(single).toMatchObject({ kind: "string", quote: "'", value: "a #{b} ' c" })
    expect(single.parts).toBeUndefined()

    const double = lex('{{ "Hi #{user.name}, #{n | abs}!" }}').tokens[1]
    expect(double.kind).toBe("string")
    expect(double.parts?.map((p) => p.kind)).toEqual(["text", "expr", "text", "expr", "text"])
    const expr = double.parts?.[1]
    expect(expr?.kind === "expr" && expr.tokens.map((t) => t.value)).toEqual(["user", ".", "name"])
  })

  test("escapes inside strings", () => {
    expect(lex('{{ "a\\"b\\\\c" }}').tokens[1].value).toBe('a"b\\c')
  })

  test("closing braces inside strings do not close the block", () => {
    expect(kinds('{{ "a}}b" }}')).toEqual(["printOpen:{{", "string:a}}b", "printClose:}}", "eof:"])
  })

  test("interpolation with nested braces", () => {
    const t = lex('{{ "#{ {"k": v}.k }" }}').tokens[1]
    expect(t.parts?.[0].kind).toBe("expr")
    expect(lex('{{ "#{ {"k": v}.k }" }}').diagnostics).toEqual([])
  })

  test("unterminated string and block", () => {
    const r = lex('{{ "abc')
    expect(r.tokens[1]).toMatchObject({ kind: "string", unterminated: true })
    expect(r.diagnostics.map((d) => d.code)).toEqual(["E001", "E001"])
    expect(lex("{% if x").diagnostics[0].message).toContain("%}")
  })

  test("verbatim is raw text", () => {
    expect(kinds("{% verbatim %}{{ x }} {% y %}{% endverbatim %}z")).toEqual([
      "executeOpen:{%",
      "name:verbatim",
      "executeClose:%}",
      "verbatimText:{{ x }} {% y %}",
      "executeOpen:{%",
      "name:endverbatim",
      "executeClose:%}",
      "text:z",
      "eof:",
    ])
    const trimmed = lex("{%- verbatim -%}x{%- endverbatim -%}").tokens
    expect(trimmed[0]).toMatchObject({ value: "{%-", trim: true })
    expect(trimmed[2]).toMatchObject({ value: "-%}", trim: true })
    expect(trimmed[3]).toMatchObject({ kind: "verbatimText", value: "x", start: 16, end: 17 })
    expect(lex("{% verbatim %}never closed").diagnostics[0].code).toBe("E001")
  })

  test("unexpected characters become unknown tokens with a diagnostic", () => {
    const r = lex("{{ a $ b }}")
    expect(r.tokens.map((t) => t.kind)).toContain("unknown")
    expect(r.diagnostics[0].code).toBe("E006")
    expect(r.tokens.at(-2)?.kind).toBe("printClose")
  })

  test("a character outside the BMP is one unknown token, not two halves", () => {
    const r = lex("{{ 😀 }}")
    const unknown = r.tokens.filter((t) => t.kind === "unknown")
    expect(unknown).toEqual([{ kind: "unknown", value: "😀", start: 3, end: 5 }])
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]).toMatchObject({ code: "E006", start: 3, end: 5 })
    expect(r.diagnostics[0].message).toContain("'😀'")
  })

  test("an unterminated string ends at the close delimiter", () => {
    const text = '<p>{{ "abc }}</p>\n{% block content %}x{% endblock %}'
    const r = lex(text)
    expect(r.tokens[2]).toMatchObject({ kind: "string", value: "abc ", unterminated: true })
    expect(text.slice(r.tokens[2].start, r.tokens[2].end)).toBe('"abc ')
    expect(r.tokens[3]).toMatchObject({ kind: "printClose", value: "}}" })
    expect(r.tokens.filter((t) => t.kind === "name").map((t) => t.value)).toEqual([
      "block",
      "content",
      "endblock",
    ])
    expect(r.diagnostics.map((d) => [d.code, d.start, d.end])).toEqual([["E001", 6, 7]])
    const statement = lex('{% set x = "abc %}\r\n{{ y }}')
    expect(statement.tokens[4]).toMatchObject({ kind: "string", value: "abc ", unterminated: true })
    expect(statement.tokens[5]).toMatchObject({ kind: "executeClose", value: "%}" })
    expect(statement.diagnostics.map((d) => d.code)).toEqual(["E001"])
  })

  test("the cut drops interpolations after the close delimiter", () => {
    const r = lex('{{ "a #{ b } }} #{ c }\n')
    expect(r.tokens[1]).toMatchObject({ kind: "string", value: "a #{ b } ", unterminated: true })
    expect(r.tokens[1].parts?.map((p) => p.kind)).toEqual(["text", "expr", "text"])
    expect(r.tokens[2]).toMatchObject({ kind: "printClose" })
  })

  test("a string may contain the close delimiter, or span lines without one", () => {
    expect(lex('{{ "}}" }}').diagnostics).toEqual([])
    expect(lex('{{ "}}" }}').tokens[1]).toMatchObject({ kind: "string", value: "}}" })
    expect(lex('{% set x = "a %} b" %}').diagnostics).toEqual([])
    expect(lex('{{ "a\nb" }}').tokens[1]).toMatchObject({ kind: "string", value: "a\nb" })
    expect(lex('{{ "a\nb" }}').diagnostics).toEqual([])
  })

  test("a valid string keeps a close delimiter followed by a line break", () => {
    for (const text of [
      '{{ "a}}\nb" }}',
      '{% set x = "100%}\n" %}',
      '{{ "\\"}}\n" }}',
      '{% set tpl = "{% if x %}\n{{ y }}{% endif %}" %}',
      '{{ {"a": "x}}\n"} }}',
      '{% include "a%}\n" with x %}',
      '{{ f("x}}\n", "y") | upper }}',
    ]) {
      expect(lex(text).diagnostics, text).toEqual([])
    }
  })

  test("recovery keeps working on long runs of strings that never close", () => {
    // What earlier scans learned lets each later string be cut without scanning to the end,
    // so the budget for repeated scans is never used up and every string is still cut.
    const n = 3000
    const e001 = (text: string) => lex(text).diagnostics.filter((d) => d.code === "E001").length
    expect(e001('{{ \\"a }} '.repeat(n))).toBe(n)
    expect(e001(`${'{{ \\"a }} '.repeat(n)}"y`)).toBe(n)
  })

  test("a string known to run to the end is not read again for the rest of each tag", () => {
    // Each tag's rest reaches the string that opens at `'b`. Reading it to the end each time
    // would use up the budget, and the last strings would no longer be cut.
    const text = `${'\\"}}{{ "a }}" ~ {{ \'}}\' ~ {% x '.repeat(5)}'b ${"x".repeat(20000)}`
    const strings = lex(text).tokens.filter((t) => t.kind === "string")
    expect(strings.filter((t) => !t.unterminated)).toEqual([])
  })

  test("a string that starts where a read rest of a tag ends is checked again", () => {
    // The rest of the tag after `"x }}"` is read up to the `}}` after it, which ends where the
    // string `"b` starts. That string is not part of what was read, so it is checked on its own
    // and cut.
    const r = lex('{{ {"a": "x }}" }}"b }} more }}')
    const strings = r.tokens.filter((t) => t.kind === "string")
    expect(strings.map((t) => [t.start, t.end, t.unterminated ?? false])).toEqual([
      [4, 7, false],
      [9, 15, false],
      [18, 21, true],
    ])
    expect(r.tokens.find((t) => t.kind === "printClose")).toMatchObject({ start: 21, end: 23 })
    expect(r.diagnostics.map((d) => [d.code, d.start])).toEqual([
      ["E006", 17],
      ["E001", 18],
    ])
  })

  test("the budget counts reads of a tag's rest that are rejected, not ones that are accepted", () => {
    // One region is read by two cut strings, then by the tags in it. Each tag's rest is accepted
    // in `triple` and rejected in `rejected`.
    const head = '{% set x = "x %} {{ \\"a }}'
    const tail = '" z %}<p>{{ "q }}</p>{{ y }}'
    const tag = (rest: string) => `{{ 'b }}' ~ ${"x ~ ".repeat(50)}${rest} }}`
    const triple = head + tag("y").repeat(50) + tail
    const rejected = head + tag("y z").repeat(50) + tail
    const last = (text: string) =>
      lex(text)
        .tokens.filter((t) => t.kind === "string")
        .at(-1)
    // Accepted reads leave the budget for the stray quote at the end.
    expect(last(triple)).toMatchObject({ value: "q ", unterminated: true })
    // Rejected ones use it up, and after that strings follow Pebble's rules: this one runs on.
    expect(last(rejected)).toMatchObject({ value: "q }}</p>{{ y }}", unterminated: true })
  })

  test("a string with an interpolation left open ends at its line break before a tag", () => {
    const r = lex('{{ "Hi #{user.\n<p>{% if a %}{% endif %}')
    expect(r.tokens[1]).toMatchObject({ kind: "string", start: 3, end: 14, unterminated: true })
    expect(r.tokens[2]).toMatchObject({ kind: "printClose", value: "", start: 14 })
    expect(r.diagnostics.map((d) => [d.code, d.start])).toEqual([
      ["E001", 7],
      ["E001", 3],
      ["E001", 0],
    ])
  })

  test("an interpolation in a string being cut ends at its tag's delimiter", () => {
    const r = lex('{{ "Hi #{user. }}\n\n')
    expect(r.tokens[1]).toMatchObject({ kind: "string", start: 3, end: 15, unterminated: true })
    expect(r.tokens[2]).toMatchObject({ kind: "printClose", value: "}}", start: 15 })
  })

  test("a custom tag may take a string followed by a word", () => {
    expect(lex('{% mytag "a%}" foo %}').diagnostics).toEqual([])
    expect(lex('{% mytag "a%}" foo %}').tokens[2]).toMatchObject({ kind: "string", value: "a%}" })
  })

  test("a custom tag keeps its string whole after a cut string reached into it", () => {
    // The cut string runs past `\"`, where the custom tag's string starts. The stray `\` gives E006.
    const r = lex('{{ "a }} {% mytag \\"x %} y" foo %}')
    expect(r.diagnostics.map((d) => d.code)).toEqual(["E001", "E006"])
    expect(r.tokens.find((t) => t.kind === "string" && !t.unterminated)).toMatchObject({
      value: "x %} y",
    })
  })

  test("a string cut at the close delimiter keeps the trim marker on the delimiter", () => {
    const r = lex('{{- "abc -}}\n<p>')
    expect(r.tokens[1]).toMatchObject({ kind: "string", value: "abc ", unterminated: true })
    expect(r.tokens[2]).toMatchObject({ kind: "printClose", value: "-}}", trim: true })
  })

  test("a string is cut when what follows its closing quote can't follow a string", () => {
    const text = '<p>{{ "abc }}</p><a class="x">{% block b %}{% endblock %}'
    const r = lex(text)
    expect(r.tokens[2]).toMatchObject({ kind: "string", value: "abc ", unterminated: true })
    expect(r.tokens.filter((t) => t.kind === "name").map((t) => t.value)).toEqual([
      "block",
      "b",
      "endblock",
    ])
    expect(r.diagnostics.map((d) => d.code)).toEqual(["E001"])
  })

  test("interpolations nested too deeply are reported, not followed", () => {
    const text = `{{ ${'"#{'.repeat(20000)}x${'}"'.repeat(20000)} }}`
    const r = lex(text)
    expect(r.diagnostics.map((d) => d.code)).toContain("E008")
  })

  test("offsets are exact", () => {
    const text = 'x{{ "s" }}y'
    for (const t of lex(text).tokens) {
      if (t.kind === "string") expect(text.slice(t.start, t.end)).toBe('"s"')
      else if (t.kind !== "eof") expect(text.slice(t.start, t.end)).toBe(t.value)
    }
  })
})
