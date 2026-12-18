import { describe, expect, test } from "bun:test"
import { analyze, lex } from "../../../src/core"
import { growth, MAX_RATIO } from "../growth"

/**
 * Parse time must grow roughly linearly with the input. The test compares the time for 10 times
 * as much input with the time for the base size, instead of checking a fixed number of
 * milliseconds, so a slow CI machine does not make it fail. Linear growth gives a ratio near 10;
 * quadratic growth gives about 100. `growth` measures it.
 */

/** Each shape repeats one piece of template `n` times. */
const SHAPES: Record<string, (n: number) => string> = {
  "valid tags": (n) =>
    `{% extends "base.peb" %}{% block content %}${'<li class="{{ item.cls | default(\'x\') }}">{% if item.ok and i is even %}{{ item.name | upper | abbreviate(3) }}{% else %}{{ "n/a #{i}" }}{% endif %}</li>\n'.repeat(n)}{% endblock %}`,
  "unclosed prints": (n) => "{{ (".repeat(n),
  "unterminated strings": (n) => '<p>{{ "a }}</p>\n'.repeat(n),
  "one long string": (n) => `{{ "${"ab #{ c } ".repeat(n)}" }}`,
  "unexpected characters": (n) => `{{ ${"$".repeat(n)} }}`,
  "tags nested past the limit": (n) => "{% if a %}".repeat(n),
  "long chain": (n) => `{{ a${" ~ b".repeat(n)} }}`,
  "cut strings on one line": (n) => '<p>{{ "a }}</p><a class="x">'.repeat(n),
  "escaped quotes that never close": (n) => '{{ \\"a }} '.repeat(n),
  "single-quoted strings that never close": (n) => "{% \\'a %} ".repeat(n),
  // Strings inside interpolations that never close, from an adversarial review.
  "never-closing string in an interpolation": (n) => "{{ \"a }} #{ \\'b ".repeat(n),
  "one tag per line with an escaped quote": (n) => '#{{% -a\\" }}\n'.repeat(n),
  "unclosed interpolation and string": (n) => '#{{") }}'.repeat(n),
  "brace soup with strings": (n) => '}#{{{ "x }}'.repeat(n),
  "nested never-closing strings": (n) => '{{ "a }} #{ "#{ \\"b '.repeat(n),
  // The lexer reads what follows a closing quote to see whether it is the rest of an expression.
  "HTML after strings that never close": (n) =>
    '<p>{{ "a }}</p><a href="/x?a=1&b=2" class="c">{{ b }}</a>\n'.repeat(n),
  "valid strings with the delimiter in one tag": (n) => `{{ ${'"a }} b" ~ '.repeat(n)}"c" }}`,
  "expressions that run to the end after a string": (n) => '{{ "a }}" ~ ('.repeat(n),
  // A tag without its close delimiter ends before the next tag, and so does a string in it.
  "half-typed tags before tags": (n) =>
    `<p class="a">{{ f("\n{% if a %}<b title='x'>{{ y.\n</b>{% endif %}{% for i in\n`.repeat(n),
  "valid strings with tags in them in one tag": (n) => `{{ ${'"{{ a }}" ~ '.repeat(n)}"" }}`,
  "strings with tags in them before half-typed tags": (n) => '{% x "{% y %}" {{ "{{ z '.repeat(n),
  "half-typed interpolations before tags": (n) =>
    '<p>{{ "Hei #{\n<a href="#x" class="y">{% if a %}{{ b }}{% endif %}\n'.repeat(n),
  "interpolations and comments on one line": (n) => '{{ "a #{#{ "#{# '.repeat(n),
  // Each enclosing block of an end tag that closes a block further out reads that tag.
  // A tag left open drops the diagnostics of its later lines, but only those of its own.
  "tags left open with errors, one per line": (n) => "{{ $ $\n<p>{{ x }}</p>\n".repeat(n),
  // Each `#{#` looks for the end of its line and for a `#}`, which must not mean reading on.
  "interpolations before comment delimiters, one per line": (n) => '{{ "#{#\n{{ x }}\n'.repeat(n),
  "a long end tag closing a block several levels up": (n) =>
    `{% if a %}${"{% for x in y %}".repeat(Math.ceil(n / 100))}{% endif ${"x ".repeat(n)}%}`,
}

function fastest(text: string, run: (text: string) => unknown = analyze): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    run(text)
    best = Math.min(best, performance.now() - started)
  }
  return best
}

/** Doubles the base size until it takes long enough to measure reliably. */
function baseSize(build: (n: number) => string, run: (text: string) => unknown = analyze): number {
  let n = 100
  while (n < 200_000 && fastest(build(n), run) < 2) n *= 2
  return n
}

describe("parse time growth", () => {
  for (const [shape, build] of Object.entries(SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const n = baseSize(build)
      const small = build(n)
      const large = build(n * 10)
      const { ratio, summary } = await growth(
        shape,
        () => analyze(small),
        () => analyze(large),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }
})

/**
 * Shapes measured on the lexer alone, where the rest of the analysis costs so much per tag that
 * the lexer's share of a quadratic only shows at sizes too large for a unit test.
 */
const LEXER_SHAPES: Record<string, (n: number) => string> = {
  // Each `#{#` looks for a `#}` on its line; without remembering the last search, each would
  // read to the end of the text.
  "interpolations before comment delimiters": (n) => '{{ "#{#\n'.repeat(n),
}

describe("lexing time growth", () => {
  for (const [shape, build] of Object.entries(LEXER_SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const n = baseSize(build, lex)
      const small = build(n)
      const large = build(n * 10)
      const { ratio, summary } = await growth(
        shape,
        () => lex(small),
        () => lex(large),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }
})

describe("strings cut inside interpolations", () => {
  // If each level of `#{` made the lexer read the rest of the line again, the time would double
  // per level: 26 levels would take seconds instead of well under a millisecond.
  for (const text of [
    `{{ ${'"}}#{'.repeat(26)}`,
    `{% set a = ${'"%}#{'.repeat(26)}`,
    `${'<p>{{ "x }} #{ '.repeat(26)}\n`,
  ]) {
    test(`${JSON.stringify(text.slice(0, 16))}… parses without hanging`, () => {
      analyze(text)
    }, 2000)
  }
})
