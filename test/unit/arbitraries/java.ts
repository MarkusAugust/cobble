import { fc } from "../property"

/**
 * Random Java source built from a model of what it declares. The property tests parse the
 * source and compare the result with the model, so every construct here comes with the answer
 * the parser should give for it.
 */

/** A type as the parser should report it. `null` marks an argument the test doesn't check. */
export interface TypeShape {
  name: string
  args: (TypeShape | null)[]
  raw: string
}

export interface ExpectedAnnotation {
  name: string
  value?: string
}

export interface ExpectedParam {
  name: string
  type: TypeShape
  annotations: ExpectedAnnotation[]
}

export interface ExpectedField {
  name: string
  type: TypeShape
  annotations: ExpectedAnnotation[]
  modifiers: string[]
  initializer?: string
}

export interface ExpectedMethod {
  name: string
  returnType: TypeShape
  params: ExpectedParam[]
  annotations: ExpectedAnnotation[]
  modifiers: string[]
}

export interface ExpectedClass {
  fqn: string
  kind: "class" | "interface" | "record" | "enum"
  annotations: ExpectedAnnotation[]
  superclass?: TypeShape
  interfaces: TypeShape[]
  fields: ExpectedField[]
  methods: ExpectedMethod[]
  recordComponents: ExpectedParam[]
}

interface Gen<T> {
  src: string
  model: T
}

// ----- whitespace and names -----

const nl = fc.constantFrom("\n", "\r\n", "\n\n", "\n    ", "\r\n    ", "\n/* } { */\n")
/** Whitespace, or a comment where whitespace is allowed. */
const sp = fc.constantFrom(" ", " ", "\n", "\r\n", "\n  ", " /* a ; { */ ", "// a {\n")

const KEYWORDS = new Set(
  `abstract assert boolean break byte case catch char class const continue default do double else
  enum extends final finally float for goto if implements import instanceof int interface long
  native new package private protected public return short static strictfp super switch
  synchronized this throw throws transient try void volatile while true false null var record
  yield sealed permits when`.split(/\s+/),
)

const ident = fc.oneof(
  {
    arbitrary: fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,6}$/).filter((n) => !KEYWORDS.has(n)),
    weight: 8,
  },
  { arbitrary: fc.constantFrom("ærlig", "名前", "_x", "$y"), weight: 1 },
)
const className = fc.stringMatching(/^[A-Z][a-zA-Z0-9]{0,6}$/)

/** String contents with the characters that confuse a parser that doesn't know about strings. */
const stringContent = fc.string({
  unit: fc.constantFrom(..."ab /{}();=@,<>:-#".split(""), "{{", "%}", "😀", '\\"', "\\\\", "'"),
  maxLength: 8,
})

// ----- types -----

const shape = (name: string, args: TypeShape[] = [], raw = name): TypeShape => ({ name, args, raw })
const arrayOf = (t: TypeShape): TypeShape => shape("Array", [t], `${t.raw}[]`)
const opt = (s: string) => fc.constantFrom("", s)

const { refType, type } = fc.letrec<{ refType: Gen<TypeShape>; type: Gen<TypeShape> }>((tie) => {
  const simple = fc.oneof(
    fc
      .constantFrom("String", "Integer", "Long", "User", "Item", "LocalDate", "BigDecimal")
      .map((n) => ({ src: n, model: shape(n) })),
    fc
      .constantFrom("java.util.Date", "java.time.LocalDate", "com.example.User")
      .map((n) => ({ src: n, model: shape(n.split(".").pop() as string, [], n) })),
    // A type annotation inside a qualified name is not part of the type.
    fc.constant({ src: "java.util.@Nullable Date", model: shape("Date", [], "java.util.Date") }),
  )
  const generic = fc
    .tuple(
      fc.constantFrom("List", "Set", "Map", "Optional", "java.util.List"),
      fc.array(tie("refType"), { minLength: 1, maxLength: 2 }),
      opt(" "),
    )
    .map(([n, args, s]) => ({
      src: `${n}<${args.map((a) => a.src).join(`,${s}`)}>`,
      model: shape(
        n.split(".").pop() as string,
        args.map((a) => a.model),
        `${n}<${args.map((a) => a.model.raw).join(", ")}>`,
      ),
    }))
  const wildcard = fc.oneof(
    // A wildcard reads as its bound, or as Object.
    fc.constant({ src: "?", model: shape("Object", [], "?") }),
    fc
      .tuple(fc.constantFrom("extends", "super"), tie("refType"))
      .filter(([, t]) => !t.src.startsWith("?"))
      .map(([k, t]) => ({
        src: `? ${k} ${t.src}`,
        model: { ...t.model, raw: `? ${k} ${t.model.raw}` },
      })),
  )
  const array = fc
    .tuple(tie("type"), fc.constantFrom("", " @NonNull ", " @Size(max = 2) "))
    .map(([t, a]) => ({ src: `${t.src}${a}[]`, model: arrayOf(t.model) }))
  return {
    refType: fc.oneof({ maxDepth: 2, depthIdentifier: "type" }, simple, generic, array, wildcard),
    type: fc.oneof(
      { maxDepth: 2, depthIdentifier: "type" },
      simple,
      fc
        .constantFrom("int", "long", "boolean", "double", "char")
        .map((p) => ({ src: p, model: shape(p) })),
      generic,
      array,
    ),
  }
}) as unknown as { refType: fc.Arbitrary<Gen<TypeShape>>; type: fc.Arbitrary<Gen<TypeShape>> }

// ----- annotations -----

const annotationName = fc.oneof(
  fc
    .constantFrom("Controller", "GetMapping", "ModelAttribute", "Size", "NotNull", "JsonProperty")
    .map((n) => ({ src: n, name: n })),
  fc
    .constantFrom(
      "org.springframework.web.bind.annotation.RequestMapping",
      "javax.annotation.Nonnull",
    )
    .map((n) => ({ src: n, name: n.split(".").pop() as string })),
)

/** `alias` is the string given to `name =`, which only `@ModelAttribute` takes for its value. */
const annotationArgs: fc.Arbitrary<{ src: string; value?: string; alias?: string }> = fc.oneof(
  fc.constant({ src: "" }),
  fc.constant({ src: "()" }),
  stringContent.map((s) => ({ src: `("${s}")`, value: s })),
  fc.tuple(stringContent, stringContent).map(([s, t]) => ({ src: `({"${s}", "${t}"})`, value: s })),
  stringContent.map((s) => ({ src: `(value = "${s}", method = RequestMethod.GET)`, value: s })),
  stringContent.map((s) => ({ src: `(method = {RequestMethod.GET}, value = "${s}")`, value: s })),
  stringContent.map((s) => ({ src: `(name = "${s}")`, alias: s })),
  stringContent.map((s) => ({ src: `(binding = false, name = "${s}")`, alias: s })),
  fc.constant({ src: "(min = 1, max = 2)" }),
  fc.constant({ src: '(value = PATH + "/x")' }),
  fc.constant({ src: "(Constants.PATH)" }),
  fc.constant({ src: '(x = @Inner("y"), z = {@Inner, @Inner("w")})' }),
)

const annotationModel = (name: string, a: { value?: string; alias?: string }) => {
  const value = a.value ?? (name === "ModelAttribute" ? a.alias : undefined)
  return value === undefined ? { name } : { name, value }
}

const annotation: fc.Arbitrary<Gen<ExpectedAnnotation>> = fc
  .tuple(annotationName, annotationArgs)
  .map(([n, a]) => ({
    src: `@${n.src}${a.src}`,
    model: annotationModel(n.name, a),
  }))

const annotations = fc.array(fc.tuple(annotation, sp), { maxLength: 2 }).map((list) => ({
  src: list.map(([a, s]) => a.src + s).join(""),
  model: list.map(([a]) => a.model),
}))

// ----- expressions and statements -----

const expression = fc.oneof(
  fc.constantFrom("1", "0L", "2.5", "true", "null", "'{'", "'}'", "'\"'", "';'"),
  stringContent.map((s) => `"${s}"`),
  fc.constantFrom(
    "new ArrayList<>()",
    "new HashMap<String, List<String>>()",
    "new LinkedHashMap<String, Object[]>()",
    "new BiFunction<String, String, String>() {\n    public String apply(String a, String b) { return a + b; }\n}",
    "Collections.<String, Integer>emptyMap()",
    "Collections.<String, Object[]>emptyMap()",
    "Tuple.<A, B, C>of()",
    "a < b",
    "c > d",
    "(Map<String, Integer>) x",
    "Triple<A, B, C>::new",
    "HashMap<String, int[]>::new",
    "Arrays::<Object, Object, Object>asList",
    "o instanceof Triple<A, B, C> t && t.ok()",
    "compute()",
    "List.of(1, 2)",
    "x -> x + 1",
    "() -> { return 1; }",
    "a ? b : c",
    "{1, 2, 3}",
    '"""\n    text " "" { ; } \\""" end\n    """',
    "new Comparator<String>() {\n    public int compare(String a, String b) { return 0; }\n}",
  ),
)

const statement = fc.oneof(
  expression.map((e) => `Object v = ${e};`),
  fc.constantFrom(
    "return;",
    "// a comment with { and ;",
    "/* block } comment */",
    "if (a) { b(); } else { c(); }",
    "list.forEach(x -> { System.out.println(x); });",
    "new Thread(new Runnable() { public void run() {} }).start();",
    "for (int i = 0; i < 10; i++) { continue; }",
    "switch (x) { case 1 -> y(); default -> z(); }",
    'model.addAttribute("x", 1);',
  ),
)

const body = fc
  .array(fc.tuple(nl, statement), { maxLength: 3 })
  .map((list) => `{${list.map(([n, s]) => n + s).join("")}\n}`)

// ----- members -----

const visibility = fc.constantFrom([], ["public"], ["private"], ["protected"])
const fieldModifiers = fc
  .tuple(visibility, fc.boolean(), fc.boolean())
  .map(([v, s, f]) => [...v, ...(s ? ["static"] : []), ...(f ? ["final"] : [])])
const methodModifiers = fc
  .tuple(visibility, fc.boolean(), fc.boolean())
  .map(([v, s, f]) => [...v, ...(s ? ["static"] : []), ...(f ? ["final"] : [])])

/** A field declaration; with several declarators it declares several fields. */
const field: fc.Arbitrary<Gen<ExpectedField[]>> = fc
  .tuple(
    annotations,
    fieldModifiers,
    type,
    fc.array(fc.tuple(ident, fc.option(expression), fc.boolean()), { minLength: 1, maxLength: 2 }),
    sp,
  )
  .map(([a, mods, t, declarators, s]) => ({
    src: `${a.src}${mods.map((m) => `${m} `).join("")}${t.src} ${declarators
      .map(([n, init, dims]) => `${n}${dims ? "[]" : ""}${init === null ? "" : ` = ${init}`}`)
      .join(`,${s}`)};`,
    model: declarators.map(([n, init, dims]) => ({
      name: n,
      type: dims ? arrayOf(t.model) : t.model,
      annotations: a.model,
      modifiers: mods,
      ...(init === null ? {} : { initializer: init }),
    })),
  }))
  .filter((f) => new Set(f.model.map((x) => x.name)).size === f.model.length)

const param: fc.Arbitrary<Gen<ExpectedParam>> = fc
  .tuple(annotations, fc.boolean(), type, ident, fc.boolean())
  .map(([a, fin, t, n, dims]) => ({
    src: `${a.src}${fin ? "final " : ""}${t.src} ${n}${dims ? "[]" : ""}`,
    model: { name: n, type: dims ? arrayOf(t.model) : t.model, annotations: a.model },
  }))

const params = fc
  .tuple(
    fc.array(param, { maxLength: 3 }),
    fc.option(fc.tuple(type, ident, fc.constantFrom("", " @A "))),
    sp,
  )
  .map(([list, varargs, s]) => {
    const all = [...list]
    if (varargs) {
      const [t, n, varargsAnnotation] = varargs
      all.push({
        src: `${t.src}${varargsAnnotation}... ${n}`,
        model: { name: n, type: arrayOf(t.model), annotations: [] },
      })
    }
    return { src: all.map((p) => p.src).join(`,${s}`), model: all.map((p) => p.model) }
  })

const typeParameters = fc.constantFrom(
  "",
  "<T> ",
  "<T extends Comparable<T>> ",
  "<K, V extends List<K>> ",
  "<T extends Number & Comparable<T>> ",
)
const throwsClause = fc.constantFrom(
  "",
  " throws IOException",
  " throws IOException, java.sql.SQLException",
)

const methodWith = (modifiers: fc.Arbitrary<string[]>): fc.Arbitrary<Gen<ExpectedMethod>> =>
  fc
    .tuple(
      annotations,
      modifiers,
      typeParameters,
      fc.oneof(type, fc.constant({ src: "void", model: shape("void") })),
      ident,
      params,
      throwsClause,
      fc.oneof({ arbitrary: body, weight: 4 }, { arbitrary: fc.constant(";"), weight: 1 }),
    )
    .map(([a, mods, tp, ret, n, p, th, b]) => ({
      src: `${a.src}${mods.map((m) => `${m} `).join("")}${tp}${ret.src} ${n}(${p.src})${th} ${b}`,
      model: {
        name: n,
        returnType: ret.model,
        params: p.model,
        annotations: a.model,
        modifiers: mods,
      },
    }))

const method = methodWith(methodModifiers)

/** Interface methods: abstract, or with a body as `default`, `static` or `private` methods. */
const interfaceMethod = methodWith(
  fc.constantFrom([], ["public"], ["default"], ["public", "default"], ["static"], ["private"]),
)

const constructor = (cls: string): fc.Arbitrary<Gen<ExpectedMethod>> =>
  fc.tuple(annotations, visibility, params, body).map(([a, mods, p, b]) => ({
    src: `${a.src}${mods.map((m) => `${m} `).join("")}${cls}(${p.src}) ${b}`,
    model: {
      name: "<init>",
      returnType: shape("void"),
      params: p.model,
      annotations: a.model,
      modifiers: mods,
    },
  }))

const comment = fc.constantFrom(
  "// a comment with { and ;",
  "/* block { comment } */",
  "/**\n     * Javadoc with {@code x} and @param y.\n     */",
)

type Member =
  | { kind: "field"; gen: Gen<ExpectedField[]> }
  | { kind: "method"; gen: Gen<ExpectedMethod> }
  | { kind: "other"; src: string; classes: ExpectedClass[] }

const membersOf = (cls: string, nested: fc.Arbitrary<Gen<ExpectedClass[]>> | null) =>
  fc.array(
    fc.oneof(
      field.map((gen): Member => ({ kind: "field", gen })),
      method.map((gen): Member => ({ kind: "method", gen })),
      constructor(cls).map((gen): Member => ({ kind: "method", gen })),
      comment.map((src): Member => ({ kind: "other", src, classes: [] })),
      fc
        .constantFrom("static {\n    init();\n}", "{\n    x = 1;\n}")
        .map((src): Member => ({ kind: "other", src, classes: [] })),
      ...(nested
        ? [nested.map((g): Member => ({ kind: "other", src: g.src, classes: g.model }))]
        : []),
    ),
    { maxLength: 5 },
  )

function renderMembers(members: Member[], separators: string[]) {
  let src = ""
  const fields: ExpectedField[] = []
  const methods: ExpectedMethod[] = []
  const classes: ExpectedClass[] = []
  members.forEach((m, i) => {
    src += separators[i % separators.length]
    if (m.kind === "field") {
      src += m.gen.src
      fields.push(...m.gen.model)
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

const supertypes = fc.array(
  refType.filter((t) => !t.src.startsWith("?")),
  { maxLength: 2 },
)

/** Prefixes nested class names with the outer class's fqn. */
const nestUnder = (prefix: string, classes: ExpectedClass[]) =>
  classes.map((c) => ({ ...c, fqn: `${prefix}.${c.fqn}` }))

const classDeclaration = (nested: fc.Arbitrary<Gen<ExpectedClass[]>> | null) =>
  className.chain((name) =>
    fc
      .tuple(
        annotations,
        fc.constantFrom([], ["public"], ["public", "abstract"], ["final"], ["static"], ["sealed"]),
        fc.constantFrom("", "<T>", "<T extends Comparable<T>>", "<T extends Number & Runnable>"),
        fc.option(refType.filter((t) => !t.src.startsWith("?"))),
        supertypes,
        membersOf(name, nested),
        fc.array(nl, { minLength: 1, maxLength: 3 }),
      )
      .map(([a, mods, tp, ext, impl, members, seps]) => {
        const m = renderMembers(members, seps)
        const permits = mods.includes("sealed") ? " permits Aa, com.example.Bb" : ""
        const header = `${a.src}${mods.map((x) => `${x} `).join("")}class ${name}${tp}${ext ? ` extends ${ext.src}` : ""}${impl.length ? ` implements ${impl.map((t) => t.src).join(", ")}` : ""}${permits}`
        const cls: ExpectedClass = {
          fqn: name,
          kind: "class",
          annotations: a.model,
          ...(ext ? { superclass: ext.model as TypeShape } : {}),
          interfaces: impl.map((t) => t.model as TypeShape),
          fields: m.fields,
          methods: m.methods,
          recordComponents: [],
        }
        return { src: `${header} {${m.src}\n}`, model: [cls, ...nestUnder(name, m.classes)] }
      }),
  )

const interfaceDeclaration = className.chain((name) =>
  fc
    .tuple(
      annotations,
      supertypes,
      fc.array(
        fc.oneof(
          interfaceMethod,
          fc
            .tuple(type, ident, expression)
            .map(([t, n, e]) => ({ field: { src: `${t.src} ${n} = ${e};`, name: n, t, e } })),
        ),
        { maxLength: 4 },
      ),
      fc.array(nl, { minLength: 1, maxLength: 3 }),
    )
    .map(([a, ext, members, seps]) => {
      let src = ""
      const methods: ExpectedMethod[] = []
      const fields: ExpectedField[] = []
      members.forEach((m, i) => {
        src += seps[i % seps.length]
        if ("field" in m) {
          src += m.field.src
          fields.push({
            name: m.field.name,
            type: m.field.t.model,
            annotations: [],
            modifiers: [],
            initializer: m.field.e,
          })
        } else {
          src += m.src
          methods.push(m.model)
        }
      })
      const cls: ExpectedClass = {
        fqn: name,
        kind: "interface",
        annotations: a.model,
        interfaces: ext.map((t) => t.model as TypeShape),
        fields,
        methods,
        recordComponents: [],
      }
      const header = `${a.src}public interface ${name}${ext.length ? ` extends ${ext.map((t) => t.src).join(", ")}` : ""}`
      return { src: `${header} {${src}\n}`, model: [cls] }
    }),
)

const recordDeclaration = className.chain((name) =>
  fc
    .tuple(
      annotations,
      fc.array(param, { maxLength: 3 }),
      supertypes,
      membersOf(name, null).map((ms) => ms.filter((m) => m.kind !== "field")),
      fc.array(nl, { minLength: 1, maxLength: 3 }),
    )
    .map(([a, components, impl, members, seps]) => {
      const m = renderMembers(members, seps)
      const cls: ExpectedClass = {
        fqn: name,
        kind: "record",
        annotations: a.model,
        interfaces: impl.map((t) => t.model as TypeShape),
        fields: [],
        methods: m.methods,
        recordComponents: components.map((c) => c.model),
      }
      const header = `${a.src}public record ${name}(${components.map((c) => c.src).join(", ")})${impl.length ? ` implements ${impl.map((t) => t.src).join(", ")}` : ""}`
      return { src: `${header} {${m.src}\n}`, model: [cls] }
    }),
)

const enumDeclaration = className.chain((name) =>
  fc
    .tuple(
      annotations,
      fc.array(
        fc.tuple(
          fc.stringMatching(/^[A-Z][A-Z_]{0,5}$/),
          fc.constantFrom(
            "",
            '("r")',
            '(1, "g")',
            ' {\n    @Override public String x() { return ""; }\n  }',
          ),
        ),
        { minLength: 1, maxLength: 3 },
      ),
      membersOf(name, null),
      fc.array(nl, { minLength: 1, maxLength: 3 }),
    )
    .filter(([, constants]) => new Set(constants.map(([c]) => c)).size === constants.length)
    .map(([a, constants, members, seps]) => {
      const m = renderMembers(members, seps)
      const cls: ExpectedClass = {
        fqn: name,
        kind: "enum",
        annotations: a.model,
        interfaces: [],
        fields: m.fields,
        methods: m.methods,
        recordComponents: [],
      }
      const list = constants.map(([c, rest]) => c + rest).join(",\n  ")
      return { src: `${a.src}public enum ${name} {\n  ${list};${m.src}\n}`, model: [cls] }
    }),
)

const nestedClass = classDeclaration(null).map((g) => ({
  ...g,
  src: g.src.replace(/\bclass /, "static class "),
}))

/** `@interface`: an interface whose elements are methods, some with a default. */
const annotationTypeDeclaration = className.chain((name) =>
  fc
    .tuple(
      annotations,
      fc.array(fc.tuple(type, ident, fc.option(expression)), { maxLength: 3 }),
      fc.array(nl, { minLength: 1, maxLength: 3 }),
    )
    .map(([a, elements, seps]) => {
      const src = elements
        .map(
          ([t, n, d], i) =>
            `${seps[i % seps.length]}${t.src} ${n}()${d === null ? "" : ` default ${d}`};`,
        )
        .join("")
      const cls: ExpectedClass = {
        fqn: name,
        kind: "interface",
        annotations: a.model,
        interfaces: [],
        fields: [],
        methods: elements.map(([t, n]) => ({
          name: n,
          returnType: t.model,
          params: [],
          annotations: [],
          modifiers: [],
        })),
        recordComponents: [],
      }
      return { src: `${a.src}public @interface ${name} {${src}\n}`, model: [cls] }
    }),
)

const topLevel = fc.oneof(
  { arbitrary: classDeclaration(nestedClass), weight: 4 },
  { arbitrary: interfaceDeclaration, weight: 1 },
  { arbitrary: recordDeclaration, weight: 1 },
  { arbitrary: enumDeclaration, weight: 1 },
  { arbitrary: annotationTypeDeclaration, weight: 1 },
)

/** A Java source file and the classes it declares, with fqns that include the package. */
export const javaFile = fc
  .tuple(fc.array(fc.tuple(topLevel, nl), { minLength: 1, maxLength: 2 }), fc.option(comment))
  .map(([types, header]) => {
    const pkg = "com.example"
    const classes = types.flatMap(([t]) => t.model).map((c) => ({ ...c, fqn: `${pkg}.${c.fqn}` }))
    const src = `${header ?? ""}\npackage ${pkg};\n\nimport java.util.*;\nimport static java.util.Objects.requireNonNull;\n\n${types.map(([t, n]) => t.src + n).join("")}`
    return { src, classes }
  })
  .filter((f) => new Set(f.classes.map((c) => c.fqn)).size === f.classes.length)
