import { fc } from "../property"
import type { ExpectedAnnotation, ExpectedField, ExpectedParam, TypeShape } from "./java"

/**
 * Random Kotlin source built from a model of what it declares, like ./java.ts. The property
 * tests parse the source and compare the result with the model.
 *
 * What the parser reports for Kotlin, and so what the model says:
 * - `?` is dropped from types, `Array<T>` reads as `T[]`, a projection `out T` or `in T` reads
 *   as `T`, `*` as `Object`, and a function type as `Function`.
 * - A class's fields are the `val`/`var` parameters of its primary constructor, then the
 *   properties in its body. A property without a type takes it from a simple initializer.
 *   Fields are `private` when declared private or protected, otherwise `public`.
 * - A function without a return type returns `void` with a block body and `Object` with an
 *   expression body; `Unit` reads as `void`. A `vararg` parameter is an array. An extension
 *   function carries its receiver as a `Receiver` annotation.
 * - The superclass is the supertype called with a constructor, `Base()`; the other supertypes
 *   are interfaces. A companion object is the nested class `Companion` unless it has a name.
 */

export interface ExpectedKotlinMethod {
  name: string
  returnType: TypeShape
  params: ExpectedParam[]
  annotations: ExpectedAnnotation[]
  modifiers: string[]
  /** Whether it has a block or expression body. */
  hasBody: boolean
}

export interface ExpectedKotlinClass {
  fqn: string
  kind: "class" | "interface" | "enum"
  annotations: ExpectedAnnotation[]
  modifiers: string[]
  superclass?: TypeShape
  interfaces: TypeShape[]
  fields: ExpectedField[]
  methods: ExpectedKotlinMethod[]
}

interface Gen<T> {
  src: string
  model: T
}

// ----- whitespace and names -----

/** A line break between declarations, sometimes with a comment or a `;`. */
const nl = fc.constantFrom(
  "\n",
  "\r\n",
  "\n\n",
  "\n    ",
  ";\n",
  "\n/* } { */\n",
  "\n/* outer /* nested } */ still a comment { */\n",
  "\n// a { comment\n",
)
/** Whitespace inside brackets, where a line break never ends anything. */
const sp = fc.constantFrom(" ", " ", "\n", "\r\n    ", " /* a , { */ ", "// a {\n")

const KEYWORDS = new Set(
  `as break class continue do else false for fun if in interface is null object package return
  super this throw true try typealias typeof val var when while by catch constructor delegate
  dynamic field file finally get import init param property receiver set setparam where
  actual abstract annotation companion const crossinline data enum expect external final infix
  inline inner internal lateinit noinline open operator out override private protected public
  reified sealed suspend tailrec vararg value it`.split(/\s+/),
)

const ident = fc.oneof(
  {
    arbitrary: fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,6}$/).filter((n) => !KEYWORDS.has(n)),
    weight: 8,
  },
  { arbitrary: fc.constantFrom("ærlig", "名前", "_x"), weight: 1 },
)
const className = fc.oneof(
  { arbitrary: fc.stringMatching(/^[A-Z][a-zA-Z0-9]{0,6}$/), weight: 9 },
  { arbitrary: fc.constant("`My Class`"), weight: 1 },
)

/** Line string contents, with templates that hold quotes, braces and strings of their own. */
const stringContent = fc
  .array(
    fc.constantFrom(
      ..."ab /{}();=@,<>:-#'".split(""),
      "{{",
      "%}",
      "😀",
      '\\"',
      "\\\\",
      "\\$",
      "$name",
      "${x}",
      '${"}"}',
      "${'\"'}",
      '${map["k"]}',
      '${if (a) "{" else "}"}',
      '${"${"\\""}"}',
      "${ {1}() }",
      '${xs.map { it }.joinToString("}")}',
      "${format(\n        a,\n    )}",
      "${xs.joinToString {\n        it\n    }}",
    ),
    { maxLength: 6 },
  )
  .map((parts) => parts.join(""))

/** Raw string contents: line breaks, lone quotes and templates, but never `"""`. */
const rawContent = fc
  .array(
    fc.constantFrom(
      "a",
      "\n",
      '"',
      '""',
      "{",
      "}",
      "$x",
      '${"\\"\\"\\""}',
      '${"}"}',
      '${"""}"""}',
      "\\",
    ),
    {
      maxLength: 6,
    },
  )
  .map((parts) => parts.join(""))
  // A raw string in a template may hold `"""`; anywhere else it would end the string.
  .filter((s) => !s.endsWith('"') && !s.replaceAll('${"""}"""}', "").includes('"""'))

const stringLiteral = fc.oneof(
  { arbitrary: stringContent.map((s) => ({ src: `"${s}"`, value: s })), weight: 4 },
  { arbitrary: rawContent.map((s) => ({ src: `"""${s}"""`, value: s })), weight: 1 },
)

// ----- types -----

const shape = (name: string, args: TypeShape[] = [], raw = name): TypeShape => ({ name, args, raw })
const arrayOf = (t: TypeShape): TypeShape => shape("Array", [t], `${t.raw}[]`)
const nullable = (g: Gen<TypeShape>, q: boolean): Gen<TypeShape> =>
  q ? { src: `${g.src}?`, model: g.model } : g

const { type, typeArg } = fc.letrec<{ type: Gen<TypeShape>; typeArg: Gen<TypeShape> }>((tie) => {
  const simple = fc.oneof(
    fc
      .constantFrom("String", "Int", "Long", "Boolean", "User", "Item", "LocalDate", "Any")
      .map((n) => ({ src: n, model: shape(n) })),
    fc
      .constantFrom("java.time.LocalDate", "com.example.User", "kotlin.collections.List")
      .map((n) => ({ src: n, model: shape(n.split(".").pop() as string, [], n) })),
  )
  const generic = fc
    .tuple(
      fc.constantFrom("List", "Set", "Map", "MutableList", "kotlin.collections.Map"),
      fc.array(tie("typeArg"), { minLength: 1, maxLength: 2 }),
      fc.oneof(fc.constantFrom(" ", ""), sp),
    )
    .map(([n, args, s]) => ({
      src: `${n}<${args.map((a) => a.src).join(`,${s}`)}>`,
      model: shape(
        n.split(".").pop() as string,
        args.map((a) => a.model),
        `${n}<${args.map((a) => a.model.raw).join(", ")}>`,
      ),
    }))
  const array = tie("type").map((t) => ({ src: `Array<${t.src}>`, model: arrayOf(t.model) }))
  const functionType = fc
    .constantFrom(
      "() -> Unit",
      "(Int) -> String",
      "(String, List<Int>) -> Boolean",
      "suspend () -> Unit",
      "String.() -> Unit",
      "((Int) -> Unit) -> Unit",
    )
    .map((src) => ({ src, model: shape("Function", [], src) }))
  const plain = fc.oneof(
    { maxDepth: 2, depthIdentifier: "type" },
    simple,
    generic,
    array,
    functionType,
  )
  return {
    type: fc
      .tuple(plain, fc.boolean())
      .map(([t, q]) =>
        nullable(t.model.name === "Function" && q ? { src: `(${t.src})`, model: t.model } : t, q),
      ),
    typeArg: fc.oneof(
      { maxDepth: 2, depthIdentifier: "type" },
      tie("type"),
      fc.constant({ src: "*", model: shape("Object", [], "*") }),
      fc.tuple(fc.constantFrom("out", "in"), tie("type")).map(([k, t]) => ({
        src: `${k} ${t.src}`,
        model: { ...t.model, raw: `${k} ${t.model.raw}` },
      })),
    ),
  }
}) as unknown as { type: fc.Arbitrary<Gen<TypeShape>>; typeArg: fc.Arbitrary<Gen<TypeShape>> }

// ----- annotations -----

const annotationName = fc.oneof(
  fc
    .constantFrom("Controller", "GetMapping", "PathVariable", "JsonProperty", "Inject")
    .map((n) => ({ src: n, name: n })),
  fc
    .constantFrom("org.springframework.web.bind.annotation.RequestMapping", "javax.inject.Named")
    .map((n) => ({ src: n, name: n.split(".").pop() as string })),
)

/** `alias` is the string given to `name =`, which only `@ModelAttribute` takes for its value. */
const annotationArgs: fc.Arbitrary<{ src: string; value?: string; alias?: string }> = fc.oneof(
  fc.constant({ src: "" }),
  fc.constant({ src: "()" }),
  stringLiteral.map((s) => ({ src: `(${s.src})`, value: s.value })),
  fc.tuple(stringLiteral, stringLiteral).map(([s, t]) => ({
    src: `([${s.src}, ${t.src}])`,
    value: s.value,
  })),
  stringLiteral.map((s) => ({
    src: `(value = ${s.src}, method = [RequestMethod.GET])`,
    value: s.value,
  })),
  stringLiteral.map((s) => ({
    src: `(method = [RequestMethod.GET], value = [${s.src}])`,
    value: s.value,
  })),
  stringLiteral.map((s) => ({ src: `(name = ${s.src})`, alias: s.value })),
  stringLiteral.map((s) => ({ src: `(binding = false, name = ${s.src})`, alias: s.value })),
  fc.constant({ src: "(min = 1, max = 2)" }),
  fc.constant({ src: '(value = PATH + "/x")' }),
  fc.constant({ src: "(Constants.PATH)" }),
  fc.constant({ src: '(x = Inner("y"), z = [Inner(), Inner("w")])' }),
)

const annotationModel = (name: string, a: { value?: string; alias?: string }) => {
  const value = a.value ?? (name === "ModelAttribute" ? a.alias : undefined)
  return value === undefined ? { name } : { name, value }
}

const annotation: fc.Arbitrary<Gen<ExpectedAnnotation>> = fc
  .tuple(fc.constantFrom("", "", "field:", "get:", "param:"), annotationName, annotationArgs)
  .map(([target, n, a]) => ({
    src: `@${target}${n.src}${a.src}`,
    model: annotationModel(n.name, a),
  }))

const annotations = fc
  .array(fc.tuple(annotation, fc.constantFrom(" ", "\n", " /* c */ ")), { maxLength: 2 })
  .map((list) => ({
    src: list.map(([a, s]) => a.src + s).join(""),
    model: list.map(([a]) => a.model),
  }))

// ----- expressions and statements -----

/** Expressions that may span lines but never end early, and their source text. */
const expression = fc.oneof(
  fc.constantFrom("1", "0L", "2.5", "true", "null", "'{'", "'}'", "'\"'", "'\\''"),
  stringLiteral.map((s) => s.src),
  fc.constantFrom(
    "listOf(1, 2)",
    "mutableMapOf<String, List<Int>>()",
    "emptyList<String>()",
    "a < b",
    "c > d",
    "x?.y ?: z",
    "if (a) b else c",
    "if (a)\n        b\n    else\n        c",
    'when (x) {\n        1 -> "a"\n        else -> "}"\n    }',
    "run {\n        1\n    }",
    "object : Runnable {\n        override fun run() {}\n    }",
    "{ x: Int -> x + 1 }",
    "items\n        .map { it.price }\n        .sum()",
    "1 +\n        2",
    "Foo::class",
    "x as String",
    "x is Int",
    "a..b",
    "arr[0]!!",
    "repo.find(id)?.let { it.name }",
  ),
)

const statement = fc.oneof(
  expression.map((e) => `val v = ${e}`),
  fc.constantFrom(
    "return",
    "// a comment with { and }",
    "/* block } /* nested { */ comment */",
    "if (a) { b() } else { c() }",
    'list.forEach { println("${it}}") }',
    "loop@ for (i in 0..10) { if (i > 2) break@loop }",
    'model["x"] = 1',
    'model.addAttribute("x", Cart(Customer(null, "x")))',
    "val (a, b) = pair",
    'fun local(): String = "}"',
    "class Local { val x = 1 }",
  ),
)

const block = fc
  .array(fc.tuple(nl, statement), { maxLength: 3 })
  .map((list) => `{${list.map(([n, s]) => n + s).join("")}\n}`)

// ----- members -----

const visibility = fc.constantFrom([], ["public"], ["private"], ["protected"], ["internal"])
const fieldVisibility = (mods: string[]) =>
  mods.includes("private") || mods.includes("protected") ? ["private"] : ["public"]

/** The type a property without one takes from its initializer. */
function inferred(init: string | null): TypeShape {
  if (init === null) return shape("Object")
  if (init.startsWith('"')) return shape("String")
  if (init === "true" || init === "false") return shape("Boolean")
  if (/^-?\d+L$/.test(init)) return shape("Long")
  if (/^-?\d+$/.test(init)) return shape("Int")
  if (/^-?\d*\.\d+$/.test(init)) return shape("Double")
  if (/^listOf\(/.test(init)) return shape("List", [shape("Object")], "List<Object>")
  return shape("Object")
}

const accessors = fc.constantFrom(
  "",
  "\n    get() = field",
  "\n    get() {\n        return field\n    }",
  "\n    private set",
  "\n    get() = field\n    set(value) {\n        field = value\n    }",
)

const property: fc.Arbitrary<Gen<ExpectedField>> = fc
  .tuple(
    annotations,
    visibility,
    fc.constantFrom([], ["override"], ["open"], ["const"], ["lateinit"]),
    fc.constantFrom("val", "var"),
    ident,
    fc.option(type),
    fc.oneof(
      { arbitrary: fc.constant({ kind: "none" as const }), weight: 1 },
      { arbitrary: expression.map((e) => ({ kind: "init" as const, e })), weight: 3 },
      {
        arbitrary: fc.constant({ kind: "by" as const, e: "lazy {\n        compute()\n    }" }),
        weight: 1,
      },
    ),
    accessors,
  )
  .map(([a, vis, extra, keyword, name, t, value, acc]) => {
    const mods = [...vis, ...extra]
    const typeSrc = t ? `: ${t.src}` : ""
    const valueSrc =
      value.kind === "init" ? ` = ${value.e}` : value.kind === "by" ? ` by ${value.e}` : ""
    const init = value.kind === "init" ? value.e : null
    return {
      src: `${a.src}${mods.map((m) => `${m} `).join("")}${keyword} ${name}${typeSrc}${valueSrc}${acc}`,
      model: {
        name,
        type: t ? t.model : inferred(init),
        annotations: a.model,
        modifiers: fieldVisibility(mods),
        ...(init === null ? {} : { initializer: init }),
      },
    }
  })

const param: fc.Arbitrary<Gen<ExpectedParam>> = fc
  .tuple(annotations, fc.boolean(), ident, type, fc.option(expression))
  .map(([a, vararg, n, t, d]) => ({
    src: `${a.src}${vararg ? "vararg " : ""}${n}: ${t.src}${d === null ? "" : ` = ${d}`}`,
    model: { name: n, type: vararg ? arrayOf(t.model) : t.model, annotations: a.model },
  }))

const params = fc
  .tuple(fc.array(param, { maxLength: 3 }), sp, fc.boolean())
  .map(([list, s, trailingComma]) => ({
    src: list.map((p) => p.src).join(`,${s}`) + (trailingComma && list.length ? "," : ""),
    model: list.map((p) => p.model),
  }))

const typeParameters = fc.constantFrom(
  "",
  "<T> ",
  "<T : Comparable<T>> ",
  "<K, V : List<K>> ",
  "<reified T> ",
)

const receiver = fc.option(
  fc.constantFrom("String", "Application", "List<T>", "Map<String, Int>?", "com.example.Foo"),
)

type BodyKind = "block" | "expression" | "none"

const functionWith = (bodies: fc.Arbitrary<BodyKind>): fc.Arbitrary<Gen<ExpectedKotlinMethod>> =>
  fc
    .tuple(
      annotations,
      visibility,
      fc.constantFrom([], ["override"], ["open"], ["suspend"], ["inline"], ["operator"]),
      typeParameters,
      receiver,
      fc.oneof(
        { arbitrary: ident.map((n) => ({ src: n, name: n })), weight: 6 },
        {
          arbitrary: fc.constantFrom("`a name with spaces`", "`class`").map((src) => ({
            src,
            name: src.slice(1, -1),
          })),
          weight: 1,
        },
      ),
      params,
      fc.option(fc.oneof(type, fc.constant({ src: "Unit", model: shape("void") }))),
      bodies,
      block,
      expression,
      fc.boolean(),
    )
    .map(([a, vis, extra, tp, recv, n, p, ret, kind, b, e, where]) => {
      const mods = [...vis, ...extra]
      const whereSrc = where && tp.startsWith("<T") ? " where T : Any" : ""
      const retSrc = (ret ? `: ${ret.src}` : "") + whereSrc
      const bodySrc = kind === "block" ? ` ${b}` : kind === "expression" ? ` = ${e}` : ""
      const returnType = ret ? ret.model : kind === "expression" ? shape("Object") : shape("void")
      return {
        src: `${a.src}${mods.map((m) => `${m} `).join("")}fun ${tp}${recv ? `${recv}.` : ""}${n.src}(${p.src})${retSrc}${bodySrc}`,
        model: {
          name: n.name,
          returnType: returnType.name === "Unit" ? shape("void") : returnType,
          params: p.model,
          annotations: recv ? [...a.model, { name: "Receiver", value: recv }] : a.model,
          modifiers: mods,
          hasBody: kind !== "none",
        },
      }
    })

const method = functionWith(fc.constantFrom<BodyKind>("block", "expression"))
const interfaceMethod = functionWith(fc.constantFrom<BodyKind>("block", "expression", "none"))

const otherMember = fc.constantFrom(
  'init {\n    check(x > 0) { "}" }\n}',
  // After a class without a body, `constructor` on the next line would be that class's primary
  // constructor; the `;` ends the class first.
  ";\nconstructor(x: Int) : this() {\n    println(x)\n}",
  "typealias Names = List<String>",
  "// a comment with { and }",
  "/** KDoc with [Link] and {@code x}. */",
)

type Member =
  | { kind: "field"; gen: Gen<ExpectedField> }
  | { kind: "method"; gen: Gen<ExpectedKotlinMethod> }
  | { kind: "other"; src: string; classes: ExpectedKotlinClass[] }

const membersOf = (
  methods: fc.Arbitrary<Gen<ExpectedKotlinMethod>>,
  nested: fc.Arbitrary<Gen<ExpectedKotlinClass[]>> | null,
) =>
  fc.array(
    fc.oneof(
      property.map((gen): Member => ({ kind: "field", gen })),
      methods.map((gen): Member => ({ kind: "method", gen })),
      otherMember.map((src): Member => ({ kind: "other", src, classes: [] })),
      ...(nested
        ? [nested.map((g): Member => ({ kind: "other", src: g.src, classes: g.model }))]
        : []),
    ),
    { maxLength: 5 },
  )

function renderMembers(members: Member[], separators: string[]) {
  let src = ""
  const fields: ExpectedField[] = []
  const methods: ExpectedKotlinMethod[] = []
  const classes: ExpectedKotlinClass[] = []
  members.forEach((m, i) => {
    src += separators[i % separators.length]
    if (m.kind === "field") {
      src += m.gen.src
      fields.push(m.gen.model)
    } else if (m.kind === "method") {
      src += m.gen.src
      methods.push(m.gen.model)
    } else {
      src += m.src
      classes.push(...m.classes)
    }
  })
  return { src, fields, methods, classes }
}

/** Primary constructor parameters: `val`/`var` ones are properties too. */
const constructorParam = fc
  .tuple(
    annotations,
    visibility,
    fc.constantFrom("val ", "var ", ""),
    ident,
    type,
    fc.option(expression),
  )
  .map(([a, vis, keyword, n, t, d]) => {
    const mods = keyword ? vis : []
    return {
      src: `${a.src}${mods.map((m) => `${m} `).join("")}${keyword}${n}: ${t.src}${d === null ? "" : ` = ${d}`}`,
      field: keyword
        ? ({
            name: n,
            type: t.model,
            annotations: a.model,
            modifiers: fieldVisibility(mods),
          } as ExpectedField)
        : null,
    }
  })

const primaryConstructor = fc.option(
  fc
    .tuple(
      fc.constantFrom("", " private constructor", " @Inject constructor", " constructor"),
      fc.array(constructorParam, { maxLength: 3 }),
      sp,
    )
    .map(([prefix, list, s]) => ({
      src: `${prefix}(${list.map((p) => p.src).join(`,${s}`)})`,
      fields: list.flatMap((p) => (p.field ? [p.field] : [])),
    })),
)

const supertype = fc.oneof(
  fc
    .tuple(
      fc.constantFrom("Base", "com.example.Base", "Base<String>"),
      fc.constantFrom("()", '("x", 1)'),
    )
    .map(([t, args]) => ({
      src: `${t}${args}`,
      superclass: true,
      model: t.includes("<")
        ? shape("Base", [shape("String")], "Base<String>")
        : shape("Base", [], t),
    })),
  fc
    .constantFrom("Runnable", "Comparable<Item>", "Filter by delegate", "java.io.Serializable")
    .map((t) => {
      const name = t.split(" ")[0]
      const model = name.includes("<")
        ? shape("Comparable", [shape("Item")], name)
        : shape(name.split(".").pop() as string, [], name)
      return { src: t, superclass: false, model }
    }),
)

/** Names nested classes under the outer class. */
const nestUnder = (prefix: string, classes: ExpectedKotlinClass[]) =>
  classes.map((c) => ({ ...c, fqn: `${prefix}.${c.fqn}` }))

const classTypeParameters = fc.constantFrom("", "<T>", "<T : Comparable<T>>", "<out T, in R>")

type ClassKeyword = "class" | "interface" | "object" | "enum" | "companion"

const classDeclaration = (
  keyword: ClassKeyword,
  nested: fc.Arbitrary<Gen<ExpectedKotlinClass[]>> | null,
): fc.Arbitrary<Gen<ExpectedKotlinClass[]>> =>
  fc
    .tuple(
      keyword === "companion" ? fc.constantFrom("", "Factory") : className,
      annotations,
      keyword === "class"
        ? fc.constantFrom([], ["data"], ["open"], ["abstract"], ["sealed"], ["public", "inner"])
        : keyword === "interface"
          ? fc.constantFrom([], ["sealed"], ["fun"])
          : fc.constantFrom([], ["private"]),
      keyword === "class" || keyword === "interface" ? classTypeParameters : fc.constant(""),
      keyword === "class" || keyword === "enum" ? primaryConstructor : fc.constant(null),
      fc.array(supertype, { maxLength: 2 }),
      membersOf(keyword === "interface" ? interfaceMethod : method, nested),
      fc.array(nl, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      fc.array(
        fc.tuple(
          fc.stringMatching(/^[A-Z][A-Z_]{0,5}$/),
          fc.constantFrom("", "(1)", ' {\n    override fun x() = "}"\n  }'),
        ),
        {
          minLength: 1,
          maxLength: 3,
        },
      ),
    )
    .filter(([, , , , , supers]) => supers.filter((s) => s.superclass).length <= 1)
    .filter(
      ([, , , , , , , , , entries]) => new Set(entries.map(([e]) => e)).size === entries.length,
    )
    .map(([rawName, a, mods, tp, ctor, supers, members, seps, withBody, entries]) => {
      const name = keyword === "companion" ? rawName || "Companion" : rawName.replace(/`/g, "")
      const m = renderMembers(members, seps)
      const isInterface = keyword === "interface"
      const head =
        keyword === "enum" ? "enum class" : keyword === "companion" ? "companion object" : keyword
      const supersSrc = supers.length ? ` : ${supers.map((s) => s.src).join(", ")}` : ""
      const header = `${a.src}${mods.map((x) => `${x} `).join("")}${head}${rawName ? ` ${rawName}` : ""}${tp}${ctor?.src ?? ""}${supersSrc}`
      const enumEntries =
        keyword === "enum" ? `\n  ${entries.map(([e, rest]) => e + rest).join(",\n  ")};` : ""
      const hasBody =
        withBody || keyword === "enum" || members.length > 0 || keyword === "companion"
      const superclass = isInterface ? undefined : supers.find((s) => s.superclass)
      const cls: ExpectedKotlinClass = {
        fqn: name,
        kind: isInterface ? "interface" : keyword === "enum" ? "enum" : "class",
        annotations: a.model,
        modifiers: [
          ...mods,
          ...(keyword === "enum" ? ["enum"] : keyword === "companion" ? ["companion"] : []),
          "kotlin",
        ],
        ...(superclass ? { superclass: superclass.model } : {}),
        interfaces: supers.filter((s) => s !== superclass).map((s) => s.model),
        fields: hasBody ? [...(ctor?.fields ?? []), ...m.fields] : (ctor?.fields ?? []),
        methods: hasBody ? m.methods : [],
      }
      return {
        src: hasBody ? `${header} {${enumEntries}${m.src}\n}` : header,
        model: [cls, ...(hasBody ? nestUnder(name, m.classes) : [])],
      }
    })

const nestedClass = fc.oneof(
  classDeclaration("class", null),
  classDeclaration("object", null),
  classDeclaration("companion", null),
  classDeclaration("enum", null),
)

const topLevelClass = fc.oneof(
  { arbitrary: classDeclaration("class", nestedClass), weight: 4 },
  { arbitrary: classDeclaration("interface", null), weight: 1 },
  { arbitrary: classDeclaration("object", nestedClass), weight: 1 },
  { arbitrary: classDeclaration("enum", null), weight: 1 },
)

type TopLevel =
  | { kind: "classes"; gen: Gen<ExpectedKotlinClass[]> }
  | { kind: "function"; gen: Gen<ExpectedKotlinMethod> }
  | { kind: "other"; src: string }

const topLevel = fc.oneof(
  { arbitrary: topLevelClass.map((gen): TopLevel => ({ kind: "classes", gen })), weight: 3 },
  { arbitrary: method.map((gen): TopLevel => ({ kind: "function", gen })), weight: 2 },
  {
    arbitrary: fc
      .oneof(
        property.map((p) => p.src),
        fc.constant("typealias Ids = List<Long>"),
      )
      .map((src): TopLevel => ({ kind: "other", src })),
    weight: 1,
  },
)

/** A Kotlin source file with the classes and top-level functions it declares. */
export const kotlinFile = fc
  .tuple(
    fc.array(fc.tuple(topLevel, nl), { minLength: 1, maxLength: 3 }),
    fc.constantFrom("", '@file:JvmName("Shop")\n', "/* header { */\n"),
  )
  .map(([decls, header]) => {
    const pkg = "com.example"
    const classes = decls
      .flatMap(([d]) => (d.kind === "classes" ? d.gen.model : []))
      .map((c) => ({ ...c, fqn: `${pkg}.${c.fqn}` }))
    const functions = decls.flatMap(([d]) => (d.kind === "function" ? [d.gen.model] : []))
    const body = decls.map(([d, n]) => (d.kind === "other" ? d.src : d.gen.src) + n).join("")
    const src = `${header}package ${pkg}\n\nimport java.util.*\nimport io.ktor.server.routing.get as route\n\n${body}`
    return { src, classes, functions }
  })
  .filter((f) => new Set(f.classes.map((c) => c.fqn)).size === f.classes.length)
