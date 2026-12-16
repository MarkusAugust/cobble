import { describe, expect, test } from "bun:test"
import {
  type JavaAnnotation,
  type JavaClass,
  type JavaMethod,
  type JavaParam,
  type JavaType,
  parseKotlin,
} from "../../../src/core"
import type { ExpectedAnnotation, ExpectedParam, TypeShape } from "../arbitraries/java"
import {
  type ExpectedKotlinClass,
  type ExpectedKotlinMethod,
  kotlinFile,
} from "../arbitraries/kotlin"
import { fc } from "../property"

/** The actual type, reduced to what the expected one checks. */
function typeShape(actual: JavaType | undefined, expected: TypeShape | null | undefined) {
  if (expected === null) return null
  if (actual === undefined) return undefined
  const args: (TypeShape | null | undefined)[] = actual.args.map((a, i) =>
    typeShape(a, i < (expected?.args.length ?? 0) ? expected?.args[i] : undefined),
  )
  return { name: actual.name, args, raw: actual.raw }
}

const annotationShape = (list: JavaAnnotation[]): ExpectedAnnotation[] =>
  list.map((a) => (a.value === undefined ? { name: a.name } : { name: a.name, value: a.value }))

const paramShape = (list: JavaParam[], expected: ExpectedParam[]) =>
  list.map((p, i) => ({
    name: p.name,
    type: typeShape(p.type, expected[i]?.type),
    annotations: annotationShape(p.annotations),
  }))

const methodShape = (m: JavaMethod, expected: ExpectedKotlinMethod | undefined) => ({
  name: m.name,
  returnType: typeShape(m.returnType, expected?.returnType),
  params: paramShape(m.params, expected?.params ?? []),
  annotations: annotationShape(m.annotations),
  modifiers: m.modifiers,
  hasBody: m.bodyOffset !== -1,
})

function classShape(actual: JavaClass, expected: ExpectedKotlinClass | undefined) {
  return {
    fqn: actual.fqn,
    kind: actual.kind,
    annotations: annotationShape(actual.annotations),
    modifiers: actual.modifiers,
    ...(actual.superclass
      ? { superclass: typeShape(actual.superclass, expected?.superclass) }
      : {}),
    interfaces: actual.interfaces.map((t, i) => typeShape(t, expected?.interfaces[i])),
    fields: actual.fields.map((f, i) => ({
      name: f.name,
      type: typeShape(f.type, expected?.fields[i]?.type),
      annotations: annotationShape(f.annotations),
      modifiers: f.modifiers,
      ...(f.initializer === undefined ? {} : { initializer: f.initializer }),
    })),
    methods: actual.methods.map((m, i) => methodShape(m, expected?.methods[i])),
  }
}

/** Every offset the parser reports points at the name or body it belongs to. */
function checkOffsets(text: string, classes: JavaClass[], functions: JavaMethod[]) {
  const checkMethod = (m: JavaMethod) => {
    expect(text.slice(m.nameOffset, m.nameOffset + m.name.length)).toBe(m.name)
    if (m.bodyOffset === -1) return
    const block =
      text[m.bodyOffset - 1] === "{" &&
      text.slice(m.bodyOffset, m.bodyOffset + m.body.length) === m.body
    if (!block) {
      // An expression body reads as `return <expression>`, placed so that an index into the
      // body is still an offset into the file.
      expect(m.body.startsWith("return ")).toBe(true)
      const expression = m.body.slice("return ".length)
      const at = m.bodyOffset + "return ".length
      expect(text.slice(at, at + expression.length)).toBe(expression)
    }
  }
  for (const c of classes) {
    if (c.name === "Companion" && text.startsWith("object", c.nameOffset)) {
      // An unnamed companion object: its offset is on the keyword.
    } else expect(text.slice(c.nameOffset, c.nameOffset + c.name.length)).toBe(c.name)
    for (const f of c.fields)
      expect(text.slice(f.nameOffset, f.nameOffset + f.name.length)).toBe(f.name)
    for (const m of c.methods) checkMethod(m)
  }
  for (const m of functions) checkMethod(m)
}

describe("Kotlin parser properties", () => {
  test("a generated file parses back into the model it was generated from", () => {
    fc.assert(
      fc.property(kotlinFile, (file) => {
        const parsed = parseKotlin(file.src, "/X.kt")
        const byFqn = new Map(file.classes.map((c) => [c.fqn, c]))
        const sort = <T extends { fqn: string }>(list: T[]) =>
          [...list].sort((a, b) => a.fqn.localeCompare(b.fqn))
        expect(sort(parsed.classes.map((c) => classShape(c, byFqn.get(c.fqn))))).toEqual(
          sort(file.classes),
        )
        expect(
          (parsed.topLevelFunctions ?? []).map((m, i) => methodShape(m, file.functions[i])),
        ).toEqual(file.functions)
        expect(parsed.package).toBe("com.example")
        expect(parsed.imports).toEqual(["java.util.*", "io.ktor.server.routing.get"])
      }),
    )
  })

  test("name and body offsets point at the name and the body in the source", () => {
    fc.assert(
      fc.property(kotlinFile, (file) => {
        const parsed = parseKotlin(file.src, "/X.kt")
        checkOffsets(file.src, parsed.classes, parsed.topLevelFunctions ?? [])
      }),
    )
  })

  test("half-written or damaged source never throws, and offsets stay on the names", () => {
    const pieces = [
      "{",
      "}",
      "(",
      ")",
      "<",
      ">",
      "=",
      "@",
      '"',
      '"""',
      "'",
      "${",
      "/*",
      "//",
      "\n",
      "`",
      "class",
      "fun",
      "val",
    ]
    const damaged = fc
      .tuple(kotlinFile, fc.nat(), fc.nat(), fc.nat(12), fc.constantFrom("", ...pieces))
      .map(([file, cutAt, at, length, insert]) => {
        const points = Array.from(file.src).slice(0, cutAt % (file.src.length + 1))
        points.splice(at % (points.length + 1), length, insert)
        return points.join("")
      })
    fc.assert(
      fc.property(damaged, (text) => {
        const parsed = parseKotlin(text, "/X.kt")
        checkOffsets(text, parsed.classes, parsed.topLevelFunctions ?? [])
      }),
    )
  })
})
