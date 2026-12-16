import { describe, expect, test } from "bun:test"
import {
  type JavaAnnotation,
  type JavaClass,
  type JavaParam,
  type JavaType,
  parseJava,
} from "../../../src/core"
import {
  type ExpectedAnnotation,
  type ExpectedClass,
  type ExpectedParam,
  javaFile,
  type TypeShape,
} from "../arbitraries/java"
import { fc } from "../property"

/** The actual type, reduced to what the expected one checks (`null` arguments are not checked). */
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

/** The parsed class in the shape of the expected one, so the two can be compared directly. */
function classShape(actual: JavaClass, expected: ExpectedClass | undefined) {
  const method = (i: number) => expected?.methods[i]
  return {
    fqn: actual.fqn,
    kind: actual.kind,
    annotations: annotationShape(actual.annotations),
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
    methods: actual.methods.map((m, i) => ({
      name: m.name,
      returnType: typeShape(m.returnType, method(i)?.returnType),
      params: paramShape(m.params, method(i)?.params ?? []),
      annotations: annotationShape(m.annotations),
      modifiers: m.modifiers,
    })),
    recordComponents: paramShape(actual.recordComponents, expected?.recordComponents ?? []),
  }
}

describe("Java parser properties", () => {
  test("a generated class parses back into the model it was generated from", () => {
    fc.assert(
      fc.property(javaFile, (file) => {
        const parsed = parseJava(file.src, "/X.java")
        const byFqn = new Map(file.classes.map((c) => [c.fqn, c]))
        const actual = parsed.classes.map((c) => classShape(c, byFqn.get(c.fqn)))
        const sort = <T extends { fqn: string }>(list: T[]) =>
          [...list].sort((a, b) => a.fqn.localeCompare(b.fqn))
        expect(sort(actual)).toEqual(sort(file.classes))
      }),
    )
  })

  test("name and body offsets point at the name and the body in the source", () => {
    fc.assert(
      fc.property(javaFile, (file) => {
        const text = file.src
        for (const c of parseJava(text, "/X.java").classes) {
          expect(text.slice(c.nameOffset, c.nameOffset + c.name.length)).toBe(c.name)
          for (const f of c.fields) {
            expect(text.slice(f.nameOffset, f.nameOffset + f.name.length)).toBe(f.name)
          }
          for (const m of c.methods) {
            const name = m.name === "<init>" ? c.name : m.name
            expect(text.slice(m.nameOffset, m.nameOffset + name.length)).toBe(name)
            if (m.bodyOffset !== -1) {
              expect(text.slice(m.bodyOffset, m.bodyOffset + m.body.length)).toBe(m.body)
              expect(text[m.bodyOffset - 1], "the body follows its {").toBe("{")
              expect(text[m.bodyOffset + m.body.length], "the body ends at its }").toBe("}")
            }
          }
        }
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
      ";",
      ",",
      "=",
      "@",
      '"',
      "'",
      "/*",
      "//",
      "\n",
      "class",
      "record",
    ]
    const damaged = fc
      .tuple(javaFile, fc.nat(), fc.nat(), fc.nat(12), fc.constantFrom("", ...pieces))
      .map(([file, cutAt, at, length, insert]) => {
        const points = Array.from(file.src).slice(0, cutAt % (file.src.length + 1))
        points.splice(at % (points.length + 1), length, insert)
        return points.join("")
      })
    fc.assert(
      fc.property(damaged, (text) => {
        for (const c of parseJava(text, "/X.java").classes) {
          expect(text.slice(c.nameOffset, c.nameOffset + c.name.length)).toBe(c.name)
          for (const f of c.fields) {
            expect(text.slice(f.nameOffset, f.nameOffset + f.name.length)).toBe(f.name)
          }
          for (const m of c.methods) {
            const name = m.name === "<init>" ? c.name : m.name
            expect(text.slice(m.nameOffset, m.nameOffset + name.length)).toBe(name)
            if (m.bodyOffset !== -1) {
              expect(text.slice(m.bodyOffset, m.bodyOffset + m.body.length)).toBe(m.body)
            }
          }
        }
      }),
    )
  })
})
