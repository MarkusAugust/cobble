import { describe, expect, test } from "bun:test"
import { JavaModel, parseJava, parseKotlin } from "../../../src/core"

/** As in parser.growth.test.ts: 10 times the input may take at most 30 times as long. */
const MAX_RATIO = 30

const java = (body: string) =>
  `package a;\n@Controller\nclass C {\n  @GetMapping("/a") String a(Model model) {\n${body}    return "a";\n  }\n}`
const kotlin = (body: string) =>
  `package a\n@Controller\nclass K {\n  @GetMapping("/a") fun a(model: Model): String {\n${body}    return "a"\n  }\n}`
const numbered = (n: number, line: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => line(i)).join("")

/** Shapes that make the model find attributes in a loop: each must stay linear. */
const SHAPES: Record<string, (n: number) => string> = {
  "many addAttribute calls": (n) =>
    java(numbered(n, (i) => `    model.addAttribute("a${i}", 1);\n`)),
  "many addAllAttributes calls": (n) =>
    java(numbered(n, (i) => `    model.addAllAttributes(Map.of("a${i}", 1, "b${i}", "x"));\n`)),
  "one local map passed many times": (n) =>
    java(
      `    Map<String, Object> m = Map.of("k", 1);\n${"    model.addAllAttributes(m);\n".repeat(n)}`,
    ),
  "many local maps passed once each": (n) =>
    java(
      numbered(
        n,
        (i) =>
          `    Map<String, Object> m${i} = Map.of("k${i}", 1);\n    model.mergeAttributes(m${i});\n`,
      ),
    ),
  "many puts to one map": (n) =>
    java(
      `    Map<String, Object> m = new HashMap<>();\n${'    m.put("k", 1);\n'.repeat(n)}    model.addAllAttributes(m);\n`,
    ),
  "many comments before a key": (n) =>
    java(`    model.addAttribute(${"/* c */ // d\n".repeat(n)}"k", 1);\n`),
  "many entries in one Map.of": (n) =>
    java(
      `    model.addAllAttributes(Map.<String, Object>of(${numbered(n, (i) => `"a${i}", ${i}, `)}"z", 0));\n`,
    ),
  "many entries in one Map.ofEntries": (n) =>
    java(
      `    model.addAllAttributes(Map.ofEntries(${numbered(n, (i) => `entry("a${i}", ${i}), `)}entry("z", 0)));\n`,
    ),
  "many comparisons in arguments": (n) =>
    java(`    model.addAllAttributes(Map.of("k", ${"a < b < ".repeat(n)}c));\n`),
  "many unclosed angles in arguments": (n) =>
    java(`    model.addAllAttributes(Map.of("k", ${"a<b, ".repeat(n)}c));\n`),
  "many handlers with a map each": (n) =>
    `package a;\n@Controller\nclass C {\n${numbered(n, (i) => `  @GetMapping("/${i}") ModelAndView h${i}() { return new ModelAndView("v${i}", Map.of("k", ${i})); }\n`)}}`,
  "many maps added together": (n) =>
    kotlin(
      `    model.addAllAttributes(${numbered(n, (i) => `mapOf("a${i}" to ${i}) + ("b${i}" to 1) + `)}m)\n`,
    ),
  "a long chain of calls that keep a map's keys or add one": (n) =>
    kotlin(
      `    model.addAllAttributes(mapOf("a" to 1)${numbered(n, (i) => `.toMutableMap().plus("k${i}" to ${i})`)})\n`,
    ),
  "a pair in many brackets added to a map": (n) =>
    kotlin(
      `    model.addAllAttributes(mapOf("a" to 1) + ${"(".repeat(n)}"k" to 1${")".repeat(n)})\n`,
    ),
  "many additions to a local map": (n) =>
    kotlin(
      `    val m = mutableMapOf<String, Any>()\n${numbered(n, (i) => `    m += "k${i}" to ${i}\n    m.putAll(mapOf("p${i}" to 1))\n`)}    model.addAllAttributes(m)\n`,
    ),
  "a local map added to itself many times": (n) =>
    kotlin(
      `    val m = mutableMapOf<String, Any>("a" to 1)\n${"    m += m\n    m.putAll(m)\n".repeat(n)}    model.addAllAttributes(m)\n`,
    ),
  "a map with many keys passed many times": (n) =>
    java(
      `    Map<String, Object> m = new HashMap<>();\n${numbered(n, (i) => `    m.put("k${i}", ${i});\n`)}${"    model.addAllAttributes(m);\n".repeat(n)}`,
    ),
  "many handlers rendering one view": (n) =>
    `package a;\n@Controller\nclass C {\n${numbered(n, (i) => `  @GetMapping("/${i}") String h${i}(Model model) { model.addAttribute("a${i}", 1); return "v"; }\n`)}}`,
  "many controllers rendering one view": (n) =>
    numbered(
      n,
      (i) =>
        `@Controller\nclass C${i} {\n  @GetMapping("/${i}") String h(Model model) { model.addAttribute("a${i}", 1); return "v"; }\n}\n`,
    ),
  "many puts in a buildMap": (n) =>
    kotlin(
      `    model.addAllAttributes(buildMap<String, Any> {\n${numbered(n, (i) => `      put("k${i}", ${i})\n      this["j${i}"] = ${i}\n`)}    })\n`,
    ),
  "many puts in a double-brace map": (n) =>
    java(
      `    model.addAllAttributes(new HashMap<String, Object>() {{\n${numbered(n, (i) => `      put("k${i}", ${i});\n`)}    }});\n`,
    ),
  "a long ModelMap chain": (n) =>
    java(
      `    ModelMap m = new ModelMap("a", 1)${numbered(n, (i) => `.addAttribute("k${i}", ${i})`)};\n    model.addAllAttributes(m);\n`,
    ),
  "many attributes added in with and apply blocks": (n) =>
    kotlin(
      numbered(
        n,
        (i) =>
          `    with(model) { addAttribute("w${i}", ${i}) }\n    model.apply { addAttribute("p${i}", Pair("x", 1)) }\n`,
      ),
    ),
  "many Pair entries": (n) =>
    kotlin(
      `    model.addAllAttributes(linkedMapOf(${numbered(n, (i) => `Pair("k${i}", ${i}), `)}"z" to 0))\n`,
    ),
  "buildMaps nested deep": (n) =>
    kotlin(`    model.addAllAttributes(${'buildMap { put("a", '.repeat(n)}1${") }".repeat(n)})\n`),
  "apply blocks nested deep": (n) =>
    kotlin(
      `    model.addAllAttributes(${'mutableMapOf<String, Any>().apply { put("a", '.repeat(n)}1${") }".repeat(n)})\n`,
    ),
  "double-brace maps nested deep": (n) =>
    java(
      `    model.addAllAttributes(${'new HashMap<String, Object>() {{ put("a", '.repeat(n)}1${"); }}".repeat(n)});\n`,
    ),
  "control flow nested deep in a buildMap": (n) =>
    kotlin(
      `    model.addAllAttributes(buildMap { ${'if (c) { put("a", 1); '.repeat(n)}${"} ".repeat(n)}})\n`,
    ),
  "many control-flow blocks in a double-brace map": (n) =>
    java(
      `    model.addAllAttributes(new HashMap<String, Object>() {{\n${numbered(n, (i) => `      if (c) { put("k${i}", ${i}); } else { l.forEach(x -> { put("z", x); }); }\n`)}    }});\n`,
    ),
  "bare blocks nested deep in a double-brace map": (n) =>
    java(
      `    model.addAllAttributes(new HashMap<String, Object>() {{ ${'{ put("a", 1); '.repeat(n)}${"} ".repeat(n)}}});\n`,
    ),
  "many for-each loops": (n) =>
    java(numbered(n, (i) => `    for (var u${i} : users) { model.addAttribute("a${i}", 1); }\n`)),
  "many Kotlin pairs after comments": (n) =>
    kotlin(
      `    model.addAllAttributes(mapOf(${numbered(n, (i) => `/* c */ "a${i}" to ${i}, `)}"z" to 0))\n`,
    ),
}

function fastest(text: string): number {
  const parse = text.includes("fun ") ? parseKotlin : parseJava
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    new JavaModel([parse(text, text.includes("fun ") ? "/K.kt" : "/C.java")])
    best = Math.min(best, performance.now() - started)
  }
  return best
}

/**
 * Doubles the base size until it takes long enough to measure reliably on a busy machine: a few
 * milliseconds are mostly noise there.
 */
function baseSize(build: (n: number) => string): number {
  let n = 100
  while (n < 200_000 && fastest(build(n)) < 10) n *= 2
  return n
}

describe("model attribute search time growth", () => {
  for (const [shape, build] of Object.entries(SHAPES)) {
    test(`${shape}: 10 times the input takes at most ${MAX_RATIO} times as long`, () => {
      const n = baseSize(build)
      // A busy machine can slow one measurement down; quadratic growth fails every time.
      let ratio = Number.POSITIVE_INFINITY
      for (let attempt = 0; attempt < 3 && ratio >= MAX_RATIO; attempt++)
        ratio = Math.min(ratio, fastest(build(n * 10)) / fastest(build(n)))
      expect(ratio).toBeLessThan(MAX_RATIO)
    }, 60_000)
  }
})
