import { describe, expect, test } from "bun:test"
import { JavaModel, parseJava, parseKotlin } from "../../../src/core"
import { fc } from "../property"

// A call that passes attributes reads the same whatever whitespace and comments sit between its
// arguments: the same attributes come out, and each still points inside its key's quotes.

/** Whitespace and comments, some holding commas, brackets and quotes. */
const gap = fc
  .array(fc.constantFrom(" ", "\n", "\t", "/* c */", '/* , ) ( " */', "// x, )\n"), {
    maxLength: 3,
  })
  .map((parts) => parts.join(""))
/** The same on one line, with a space at each end, for around Kotlin's `to`. */
const inlineGap = fc
  .array(fc.constantFrom(" ", "\t", "/* c */", '/* , ) ( " */'), { maxLength: 2 })
  .map((parts) => ` ${parts.join("")} `)

const keys = fc.uniqueArray(fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,6}$/), {
  minLength: 1,
  maxLength: 4,
})

const javaValue = fc.constantFrom(
  "1",
  '"a, (b"',
  "new User()",
  "items.stream().filter(i -> i > 0).toList()",
  "a < b",
  'Map.of("inner", 2)',
  "x ? 1 : 2",
)
const kotlinValue = fc.constantFrom(
  "1",
  '"a, (b"',
  "User()",
  "items.filter { it > 0 }",
  "a < b",
  'mapOf("inner" to 2)',
  "if (x) 1 else 2",
)

/** Arguments `"k", v, …` with gaps around every comma and bracket. */
const pairs = (list: string[], values: string[], gaps: string[]) =>
  list.map((k, i) => `${gaps[3 * i]}"${k}"${gaps[3 * i + 1]},${gaps[3 * i + 2]}${values[i]}`)

const javaCall = fc
  .tuple(
    keys,
    fc.array(javaValue, { minLength: 4, maxLength: 4 }),
    fc.array(gap, { minLength: 16, maxLength: 16 }),
    fc.constantFrom("addAttribute", "Map.of", "Map.<String, Object>of", "ofEntries", "local"),
  )
  .map(([list, values, gaps, form]) => {
    const args = pairs(list, values, gaps)
    const end = gaps[15]
    let body: string
    if (form === "addAttribute")
      body = args.map((a) => `    model.addAttribute(${a}${end});\n`).join("")
    else if (form === "ofEntries")
      body = `    model.addAllAttributes(${end}Map.ofEntries(${list
        .map((_, i) => `${gaps[3 * i]}Map.entry(${args[i]}${end})`)
        .join(",")}${end}));\n`
    else if (form === "local")
      body = `    Map<String, Object> m = Map.of(${args.join(",")}${end});\n    model.mergeAttributes(${end}m${end});\n`
    else body = `    model.addAllAttributes(${end}${form}(${args.join(",")}${end})${end});\n`
    const text = `package a;\n@Controller\nclass C {\n  @GetMapping("/v") String v(Model model) {\n${body}    return "v";\n  }\n}`
    return { text, keys: list, kotlin: false }
  })

const kotlinCall = fc
  .tuple(
    keys,
    fc.array(kotlinValue, { minLength: 4, maxLength: 4 }),
    fc.array(gap, { minLength: 16, maxLength: 16 }),
    fc.array(inlineGap, { minLength: 8, maxLength: 8 }),
    fc.constantFrom("addAttribute", "mapOf", "mapOf<String, Any>", "local", "index"),
  )
  .map(([list, values, gaps, inline, form]) => {
    const end = gaps[15]
    const toPairs = list.map(
      (k, i) => `${gaps[3 * i]}"${k}"${inline[2 * i]}to${inline[2 * i + 1]}${values[i]}`,
    )
    let body: string
    if (form === "addAttribute")
      body = pairs(list, values, gaps)
        .map((a) => `    model.addAttribute(${a}${end})\n`)
        .join("")
    else if (form === "index")
      body = list.map((k, i) => `    model[${gaps[i]}"${k}"${end}] = ${values[i]}\n`).join("")
    else if (form === "local")
      body = `    val m = mapOf(${toPairs.join(",")}${end})\n    model.mergeAttributes(${end}m${end})\n`
    else body = `    model.addAllAttributes(${end}${form}(${toPairs.join(",")}${end})${end})\n`
    const text = `package a\n@Controller\nclass K {\n  @GetMapping("/v") fun v(model: Model): String {\n${body}    return "v"\n  }\n}`
    return { text, keys: list, kotlin: true }
  })

describe("attributes don't depend on the gaps between a call's arguments", () => {
  test("each key gives one attribute that points inside its quotes", () => {
    fc.assert(
      fc.property(fc.oneof(javaCall, kotlinCall), ({ text, keys, kotlin }) => {
        const file = kotlin ? parseKotlin(text, "/K.kt") : parseJava(text, "/C.java")
        const attributes = new JavaModel([file]).attributesForView("v")
        expect(attributes.map((a) => a.name).sort()).toEqual([...keys].sort())
        for (const a of attributes)
          expect(text.slice(a.offset - 1, a.offset + a.name.length + 1)).toBe(`"${a.name}"`)
      }),
    )
  })
})
