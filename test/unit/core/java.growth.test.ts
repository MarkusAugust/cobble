import { describe, expect, test } from "bun:test"
import { maskJava, parseJava } from "../../../src/core"
import { growth, MAX_RATIO } from "../growth"

/** As in parser.growth.test.ts: 10 times the input may take at most 30 times as long. */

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
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const n = baseSize(build)
      const small = build(n)
      const large = build(n * 10)
      const { ratio, summary } = await growth(
        shape,
        () => parseJava(small, "/X.java"),
        () => parseJava(large, "/X.java"),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }

  test("masking Kotlin strings stays linear on templates that never close", async () => {
    const shapes = [
      (n: number) => 'val a = "${f(\n'.repeat(n),
      (n: number) => `${'val a = "${f(\n'.repeat(n)}}`,
      (n: number) => 'val a = """${x {\n'.repeat(n),
      (n: number) => `val a = ${'"${'.repeat(n)}`,
    ]
    for (const build of shapes) {
      const time = (n: number) => {
        let best = Number.POSITIVE_INFINITY
        for (let i = 0; i < 3; i++) {
          const started = performance.now()
          maskJava(build(n), { kotlin: true })
          best = Math.min(best, performance.now() - started)
        }
        return best
      }
      let n = 1000
      while (n < 200_000 && time(n) < 2) n *= 2
      const small = build(n)
      const large = build(n * 10)
      const { ratio, summary } = await growth(
        "masking",
        () => maskJava(small, { kotlin: true }),
        () => maskJava(large, { kotlin: true }),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }
  }, 30_000)

  test("deeply nested classes don't overflow the stack", () => {
    const depth = 20_000
    const file = parseJava(`${"class A { ".repeat(depth)}${"} ".repeat(depth)}`, "/X.java")
    expect(file.classes.length).toBeGreaterThan(0)
  })

  test("a type exactly at the depth limit is read by its name, whatever its form", () => {
    // The argument at level 100 is the first one past the limit.
    const at = (inner: string) => `${"List<".repeat(100)}${inner}${">".repeat(100)}`
    const deepest = (inner: string) => {
      const file = parseJava(`class D {\n  private ${at(inner)} f;\n  int after;\n}`, "/D.java")
      const fields = file.classes[0].fields
      expect(fields.map((f) => f.name)).toEqual(["f", "after"])
      let type = fields[0].type
      for (let i = 0; i < 100; i++) type = type.args[0]
      return { name: type.name, raw: type.raw, inner: type.args[0]?.name }
    }
    expect(deepest("String")).toEqual({ name: "String", raw: "String", inner: undefined })
    expect(deepest("@Nonnull List<String>")).toEqual({
      name: "List",
      raw: "List",
      inner: undefined,
    })
    expect(deepest("? extends List<String>")).toEqual({
      name: "List",
      raw: "List",
      inner: undefined,
    })
    expect(deepest("? super Foo")).toEqual({ name: "Foo", raw: "Foo", inner: undefined })
    expect(deepest("java.util.List<String>")).toEqual({
      name: "List",
      raw: "java.util.List",
      inner: undefined,
    })
    expect(deepest("Map<List<String>, Integer>")).toEqual({
      name: "Map",
      raw: "Map",
      inner: undefined,
    })
    expect(deepest("List<String>[]")).toEqual({ name: "Array", raw: "List[]", inner: "List" })
    expect(deepest("String @A []")).toEqual({ name: "Array", raw: "String[]", inner: "String" })
    expect(deepest("List<@A(1) String>")).toEqual({ name: "List", raw: "List", inner: undefined })
    expect(deepest("@A(x = 1) List<String>")).toEqual({
      name: "List",
      raw: "List",
      inner: undefined,
    })
    // Never closed: the skip stops at the `;` or `=`, and the next member is still read.
    expect(deepest("List<@A @B(1) String>")).toMatchObject({ name: "List", raw: "List" })
    expect(deepest("String[][]")).toEqual({ name: "Array", raw: "String[][]", inner: "Array" })
    for (const end of [";", " = null;", " nested = a > b;", " nested = x -> y > z;"]) {
      const text = `class D {\n  private ${"List<".repeat(101)}String${end}\n  int after;\n}`
      const fields = parseJava(text, "/D.java").classes[0].fields.map((f) => f.name)
      // The skip stops at `;` or `=`, so nothing after them becomes a field of its own.
      expect(fields.filter((f) => f !== "nested" && f !== "after")).toEqual([])
      expect(fields).toContain("after")
    }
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
