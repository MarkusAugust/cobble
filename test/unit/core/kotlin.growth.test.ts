import { describe, expect, test } from "bun:test"
import { parseKotlin } from "../../../src/core"
import { growth, MAX_RATIO } from "../growth"

/** As in parser.growth.test.ts: 10 times the input may take at most 30 times as long. */

const SHAPES: Record<string, (n: number) => string> = {
  "many properties": (n) =>
    `class X {\n${'  @field:JsonProperty("x") private val items: Map<String, List<Item?>> = mutableMapOf()\n'.repeat(n)}}`,
  "many functions": (n) =>
    `class X {\n${'  fun <T> List<T>.get(@PathVariable("id") id: T): String = "${map["k"]}".also { println(it) }\n'.repeat(n)}}`,
  "many classes": (n) =>
    "@Controller class X(val a: Int) : Base(), Runnable { val b = 1 }\n".repeat(n),
  "many top-level functions": (n) =>
    'fun Application.route() {\n  get("/") { call.respond(1) }\n}\n'.repeat(n),
  "unclosed generics": (n) => `class X { val a: ${"Map<String, List<".repeat(n)} }`,
  "unclosed braces": (n) => `class X { fun f() ${"{ if (a) ".repeat(n)}`,
  "unclosed parentheses in parameters": (n) => `fun f(${"a: (".repeat(n)}`,
  "nested classes": (n) => `${"class A { ".repeat(n)}${"} ".repeat(n)}`,
  "lone unclosed angles": (n) => `class A { ${"val a b<".repeat(n)} }`,
  "type parameters that never close": (n) => `class A {\n${"val <\n".repeat(n)}}`,
  "unclosed line templates": (n) => `class A {\n${'  val a = "${x\n'.repeat(n)}}`,
  "unclosed templates in one line": (n) => `val a = ${'"${'.repeat(n)}`,
  "unclosed templates over lines": (n) => `class A {\n${'  val a = "${f(\n'.repeat(n)}}`,
  "open calls in templates with no brace after them": (n) => 'val a = "${f(\n'.repeat(n),
  "open calls in templates before a brace": (n) =>
    `class A {\n${'  val a = "${f(\n'.repeat(n)}}\n}`,
  "half-typed templates closed by a later brace": (n) =>
    `class A {\n${'  val a = "x ${user.\n  fun f() {}\n'.repeat(n)}}`,
  "templates that close on a later line in strings that don't": (n) =>
    `class A {\n${'  val a = "${\n    x }\n'.repeat(n)}}`,
  "half-typed templates between valid templates over lines": (n) =>
    `class A {\n${'  val a = "${x.\n}\nclass B {\n  val c = "${\n    1\n  }"\n'.repeat(n)}}`,
  "nested templates": (n) => `val a = ${'"${'.repeat(n)}x${'}"'.repeat(n)}`,
  "unclosed raw string": (n) => `val a = """${"${x} {\n".repeat(n)}`,
  "nested block comments": (n) => `${"/* ".repeat(n)}${"*/ ".repeat(n)} class A`,
  "long expression": (n) => `val a = ${"x\n  .y { 1 }\n".repeat(n)}`,
  "a run of modifiers": (n) => `${"private ".repeat(n)}class A`,
  "a run of annotations": (n) => `${'@A("x") '.repeat(n)}class A`,
}

function fastest(text: string): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    parseKotlin(text, "/X.kt")
    best = Math.min(best, performance.now() - started)
  }
  return best
}

function baseSize(build: (n: number) => string): number {
  let n = 100
  while (n < 100_000 && fastest(build(n)) < 2) n *= 2
  return n
}

describe("Kotlin parse time growth", () => {
  for (const [shape, build] of Object.entries(SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const n = baseSize(build)
      const small = build(n)
      const large = build(n * 10)
      const { ratio, summary } = await growth(
        shape,
        () => parseKotlin(small, "/X.kt"),
        () => parseKotlin(large, "/X.kt"),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }

  test("templates nested in a half-written one don't read the same text again", () => {
    // Each level used to read on past the line breaks the level inside it had already read.
    const body = "  val b = 1\n".repeat(20_000)
    const nested = (depth: number) => `class A {\n  val a = ${'"${ '.repeat(depth)}f(\n${body}}\n`
    expect(fastest(nested(99)) / fastest(nested(1))).toBeLessThan(4)
  })

  test("templates nested in a half-written one read a long comment after them once", () => {
    const comment = (depth: number) =>
      `val a = ${'"${ '.repeat(depth)}/*\n${"x".repeat(200_000)}*/ }`
    expect(fastest(comment(99)) / fastest(comment(1))).toBeLessThan(4)
  })

  test("deeply nested classes and types don't overflow the stack", () => {
    const depth = 20_000
    const file = parseKotlin(`${"class A { ".repeat(depth)}${"} ".repeat(depth)}`, "/X.kt")
    expect(file.classes.length).toBeGreaterThan(0)
    const types = parseKotlin(
      `class B(val a: ${"List<".repeat(depth)}Int${">".repeat(depth)})`,
      "/X.kt",
    )
    expect(types.classes[0].fields[0].name).toBe("a")
    const functions = parseKotlin(`class C(val f: ${"(".repeat(depth)}`, "/X.kt")
    expect(functions.classes[0].name).toBe("C")
    const raw = parseKotlin(
      `val a = ${'"""${'.repeat(depth)}x${'}"""'.repeat(depth)}\nclass D`,
      "/X.kt",
    )
    expect(raw.classes.map((c) => c.name)).toEqual(["D"])
  })
})
