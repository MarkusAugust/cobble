import { describe, expect, test } from "bun:test"
import { parseJava } from "../../../src/core"

/** As in parser.growth.test.ts: 10 times the input may take at most 30 times as long. */
const MAX_RATIO = 30

const SHAPES: Record<string, (n: number) => string> = {
  "many fields": (n) =>
    `class X {\n${"  @Size(min = 1) private List<Map<String, Item>> items = new ArrayList<>();\n".repeat(n)}}`,
  "many methods": (n) =>
    `class X {\n${'  public <T> List<T> get(@PathVariable("id") T id) { return list.stream().map(x -> { return x; }).toList(); }\n'.repeat(n)}}`,
  "many classes": (n) => "@Controller class X { int a; }\n".repeat(n),
  "unclosed generics": (n) => `class X { ${"Map<String, List<".repeat(n)} }`,
  "unclosed braces": (n) => `class X { void f() ${"{ if (a) ".repeat(n)}`,
  "nested classes": (n) => `${"class A { ".repeat(n)}${"} ".repeat(n)}`,
  "unclosed type parameters": (n) => `class X { ${"public <T extends List<".repeat(n)} }`,
  "lone unclosed angles after declarations": (n) => `class A { ${"a b<".repeat(n)} }`,
  "unclosed angles in an enum": (n) => `enum E { ${"A<".repeat(n)} }`,
}

function fastest(text: string): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    parseJava(text, "/X.java")
    best = Math.min(best, performance.now() - started)
  }
  return best
}

function baseSize(build: (n: number) => string): number {
  let n = 100
  while (n < 100_000 && fastest(build(n)) < 2) n *= 2
  return n
}

describe("Java parse time growth", () => {
  for (const [shape, build] of Object.entries(SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, () => {
      const n = baseSize(build)
      expect(fastest(build(n * 10)) / fastest(build(n))).toBeLessThan(MAX_RATIO)
    })
  }

  test("deeply nested classes don't overflow the stack", () => {
    const depth = 20_000
    const file = parseJava(`${"class A { ".repeat(depth)}${"} ".repeat(depth)}`, "/X.java")
    expect(file.classes.length).toBeGreaterThan(0)
  })

  test("type arguments nested past the depth limit don't break the declaration", () => {
    for (const depth of [500, 20_000]) {
      const type = `${"List<".repeat(depth)}String${">".repeat(depth)}`
      const file = parseJava(`class Deep {\n  private ${type} nested;\n  int after;\n}`, "/D.java")
      expect(file.classes[0].fields.map((f) => f.name)).toEqual(["nested", "after"])
      expect(file.classes[0].fields[0].type.name).toBe("List")
    }
  })
})
