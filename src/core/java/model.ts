import {
  type JavaClass,
  type JavaFile,
  type JavaMethod,
  type JavaType,
  maskJava,
  matchBrace,
  parseType,
  splitTopLevel,
  stringLiterals,
} from "./parser"

export interface JavaProperty {
  name: string
  type: JavaType
  kind: "getter" | "field" | "record" | "method"
  className: string
  filePath: string
  offset: number
}

export interface TemplateAttribute {
  name: string
  type: JavaType
  /** Where it is added, for hover and go-to-definition. */
  className: string
  methodName: string
  filePath: string
  offset: number
  /** True for `@ControllerAdvice` attributes available to every template. */
  global: boolean
}

export interface JavaExtensionEntry {
  kind: "filter" | "function" | "test"
  name: string
  params: string[]
  className: string
  filePath: string
  offset: number
}

const MAPPING_ANNOTATIONS = new Set([
  "GetMapping",
  "PostMapping",
  "PutMapping",
  "DeleteMapping",
  "PatchMapping",
  "RequestMapping",
])
const COLLECTIONS = new Set([
  "List",
  "Set",
  "Collection",
  "Iterable",
  "ArrayList",
  "LinkedList",
  "HashSet",
  "TreeSet",
  "LinkedHashSet",
  "Stream",
  "Array",
  "Optional",
  "SortedSet",
  // Kotlin
  "MutableList",
  "MutableSet",
  "MutableCollection",
  "MutableIterable",
])
const NO_PROPERTIES = new Set([
  "String",
  "Integer",
  "Long",
  "Double",
  "Float",
  "Short",
  "Byte",
  "Boolean",
  "Character",
  "int",
  "long",
  "double",
  "float",
  "short",
  "byte",
  "boolean",
  "char",
  "void",
  "Object",
  "BigDecimal",
  "BigInteger",
  "UUID",
])

const lowerFirst = (s: string) => (s ? s[0].toLowerCase() + s.slice(1) : s)

/** Collection types Spring names after their element, as `categoryList` for `List<Category>`. */
const NAMED_BY_ELEMENT = new Set([
  "Collection",
  "List",
  "Set",
  "SortedSet",
  "NavigableSet",
  "Queue",
  "Deque",
  "ArrayList",
  "LinkedList",
  "Vector",
  "Stack",
  "HashSet",
  "LinkedHashSet",
  "TreeSet",
  "EnumSet",
  "ArrayDeque",
  "PriorityQueue",
  "CopyOnWriteArrayList",
  "MutableList",
  "MutableSet",
  "MutableCollection",
])
/** Kotlin's primitive arrays, which are Java's arrays of the primitive. */
const PRIMITIVE_ARRAYS: Record<string, string> = {
  IntArray: "int",
  LongArray: "long",
  ShortArray: "short",
  ByteArray: "byte",
  CharArray: "char",
  FloatArray: "float",
  DoubleArray: "double",
  BooleanArray: "boolean",
}
/** Types Spring's reactive adapters unwrap: `Mono<Account>` is named `accountMono`. */
const REACTIVE = new Set([
  "Mono",
  "Flux",
  "Publisher",
  "Flowable",
  "Observable",
  "Single",
  "Maybe",
  "CompletableFuture",
  "CompletionStage",
  "Flow",
  "Deferred",
  "Uni",
  "Multi",
])

/** A type argument that names no class: Java's `?` or Kotlin's `*`. */
const unknown = (type: JavaType) => type.raw === "?" || type.raw === "*"

/** A class's short name as a bean property, as `Introspector.decapitalize` gives it: `URL` stays. */
const decapitalize = (s: string) => (/^\p{Lu}\p{Lu}/u.test(s) ? s : lowerFirst(s))

/**
 * The name Spring gives an unnamed `@ModelAttribute` method's value or parameter, as its
 * `Conventions` does: a collection or array is named after its element with `List` added, a
 * reactive type after its value's class with the wrapper's name added, and anything else after
 * its class. Undefined when a collection's element type isn't written, which Spring only learns
 * from the value.
 */
function conventionName(type: JavaType): string | undefined {
  // `Array` without an element is a class of that name, not an array.
  if (type.name === "Array" && type.args[0]) return `${decapitalize(type.args[0].name)}List`
  if (PRIMITIVE_ARRAYS[type.name]) return `${PRIMITIVE_ARRAYS[type.name]}List`
  if (NAMED_BY_ELEMENT.has(type.name)) {
    const element = type.args[0]
    return element && !unknown(element) ? `${decapitalize(element.name)}List` : undefined
  }
  if (REACTIVE.has(type.name)) {
    // Spring takes the value's raw class, without looking into it, and Object when it isn't
    // written: `Mono<List<Account>>` is `listMono`, `Flux<?>` is `objectFlux`.
    const value = type.args[0]
    return `${decapitalize(value?.name ?? "Object")}${type.name}`
  }
  return decapitalize(type.name)
}

/**
 * Everything the language server wants to know from Java sources: Spring controllers and the
 * templates they render with which model attributes, bean properties, and Pebble extensions.
 */
export class JavaModel {
  readonly classes = new Map<string, JavaClass[]>()
  readonly byFqn = new Map<string, JavaClass>()
  private readonly viewAttributes = new Map<string, TemplateAttribute[]>()
  /** The names in `viewAttributes`, per view. */
  private readonly viewAttributeNames = new Map<string, Set<string>>()
  private readonly globalAttributes: TemplateAttribute[] = []
  readonly extensions: JavaExtensionEntry[] = []

  /** Methods from Kotlin files, whose strings may hold `${…}` templates. */
  private readonly kotlinMethods = new Set<JavaMethod>()

  /** The class declaring each method. */
  private readonly owners = new Map<JavaMethod, JavaClass>()
  /** Method bodies as the attribute search reads them, each worked out once. */
  private readonly bodies = new Map<JavaMethod, Body>()

  private body(method: JavaMethod): Body {
    let body = this.bodies.get(method)
    if (!body) {
      const masked = maskJava(method.body, { kotlin: this.kotlinMethods.has(method) })
      // Masking turns comments into spaces and leaves everything else but string contents.
      let code = ""
      for (let i = 0; i < masked.length; i++)
        code += masked[i] === " " && method.body[i] !== " " ? " " : method.body[i]
      body = { masked, code, maps: new Map() }
      this.bodies.set(method, body)
    }
    return body
  }

  /** A method body with comments and string contents masked, as its language reads them. */
  private mask(method: JavaMethod): string {
    return this.body(method).masked
  }

  constructor(files: JavaFile[]) {
    for (const f of files) {
      if (f.filePath.endsWith(".kt")) {
        for (const m of f.topLevelFunctions ?? []) this.kotlinMethods.add(m)
        for (const c of f.classes) for (const m of c.methods) this.kotlinMethods.add(m)
      }
    }
    for (const f of files) {
      for (const c of f.classes) {
        const list = this.classes.get(c.name) ?? []
        list.push(c)
        this.classes.set(c.name, list)
        this.byFqn.set(c.fqn, c)
        for (const m of c.methods) if (!this.owners.has(m)) this.owners.set(m, c)
      }
    }
    for (const f of files) {
      for (const c of f.classes) this.collectController(c)
      if (f.topLevelFunctions?.length) {
        const synthetic: JavaClass = {
          name: fileStem(f.filePath),
          fqn: `${f.package}.${fileStem(f.filePath)}`,
          kind: "class",
          annotations: [],
          modifiers: ["kotlin"],
          interfaces: [],
          fields: [],
          methods: f.topLevelFunctions,
          recordComponents: [],
          nameOffset: 0,
          filePath: f.filePath,
        }
        this.collectController(synthetic)
      }
    }
    // Registrations first, so an implementation parsed before its extension is not also
    // listed under a name derived from its class name.
    for (const f of files) for (const c of f.classes) this.collectRegistrations(c)
    for (const f of files) for (const c of f.classes) this.collectImplementation(c, f)
  }

  classNamed(name: string): JavaClass | undefined {
    return this.byFqn.get(name) ?? this.classes.get(name.split(".").pop() ?? name)?.[0]
  }

  /** View names (as written in the controller) that have model attributes. */
  viewNames(): string[] {
    return [...this.viewAttributes.keys()]
  }

  /** Attributes available in a template rendered under `viewName`, plus global ones. */
  attributesForView(viewName: string): TemplateAttribute[] {
    const specific = this.viewAttributes.get(viewName) ?? []
    const seen = new Set(specific.map((a) => a.name))
    return [...specific, ...this.globalAttributes.filter((g) => !seen.has(g.name))]
  }

  allGlobalAttributes(): TemplateAttribute[] {
    return this.globalAttributes
  }

  /** Element type of a collection/array/optional, or undefined. */
  elementType(type: JavaType | undefined): JavaType | undefined {
    if (!type) return undefined
    if (COLLECTIONS.has(type.name)) return type.args[0]
    if (type.name === "Map") return undefined
    return undefined
  }

  /** Readable properties of a type: getters, record components and public fields, including inherited ones. */
  propertiesOf(type: JavaType | string | undefined, depth = 0): JavaProperty[] {
    if (!type) return []
    const name = typeof type === "string" ? parseType(type).name : type.name
    if (NO_PROPERTIES.has(name) || depth > 6) return []
    const cls = this.classNamed(name)
    if (!cls) return []
    const out = new Map<string, JavaProperty>()
    const add = (p: JavaProperty) => {
      if (!out.has(p.name)) out.set(p.name, p)
    }
    for (const c of cls.recordComponents)
      add({
        name: c.name,
        type: c.type,
        kind: "record",
        className: cls.name,
        filePath: cls.filePath,
        offset: c.nameOffset,
      })
    for (const m of cls.methods) {
      if (m.params.length > 0 || m.modifiers.includes("static") || m.modifiers.includes("private"))
        continue
      const getter = /^(get|is|has)(\p{Lu}.*)$/u.exec(m.name)
      if (getter && m.returnType.name !== "void")
        add({
          name: lowerFirst(getter[2]),
          type: m.returnType,
          kind: "getter",
          className: cls.name,
          filePath: cls.filePath,
          offset: m.nameOffset,
        })
    }
    for (const f of cls.fields) {
      if (f.modifiers.includes("static")) continue
      if (f.modifiers.includes("public") || cls.kind === "record")
        add({
          name: f.name,
          type: f.type,
          kind: cls.modifiers.includes("kotlin") ? "getter" : "field",
          className: cls.name,
          filePath: cls.filePath,
          offset: f.nameOffset,
        })
    }
    // Lombok-style: @Data / @Getter classes expose private fields as getters.
    if (
      cls.annotations.some((a) => a.name === "Data" || a.name === "Getter" || a.name === "Value")
    ) {
      for (const f of cls.fields) {
        if (!f.modifiers.includes("static"))
          add({
            name: f.name,
            type: f.type,
            kind: "getter",
            className: cls.name,
            filePath: cls.filePath,
            offset: f.nameOffset,
          })
      }
    }
    // Plain methods without parameters are reachable too (Pebble calls foo.bar() / foo.bar)
    for (const m of cls.methods) {
      if (
        m.params.length > 0 ||
        m.modifiers.includes("static") ||
        m.modifiers.includes("private") ||
        m.returnType.name === "void"
      )
        continue
      if (/^(get|is|has)\p{Lu}/u.test(m.name)) continue
      add({
        name: m.name,
        type: m.returnType,
        kind: "method",
        className: cls.name,
        filePath: cls.filePath,
        offset: m.nameOffset,
      })
    }
    if (cls.superclass) for (const p of this.propertiesOf(cls.superclass, depth + 1)) add(p)
    for (const i of cls.interfaces) for (const p of this.propertiesOf(i, depth + 1)) add(p)
    return [...out.values()]
  }

  /** Type of `base.segment.segment…` starting from a known root type. */
  resolveChain(root: JavaType | undefined, segments: string[]): JavaType | undefined {
    let current = root
    for (const segment of segments) {
      if (!current) return undefined
      const prop = this.propertiesOf(current).find((p) => p.name === segment)
      current = prop?.type
    }
    return current
  }

  // ----- controllers -----

  private collectController(cls: JavaClass) {
    const isAdvice = cls.annotations.some((a) => a.name === "ControllerAdvice")
    const isController =
      cls.annotations.some((a) => a.name === "Controller" || a.name === "RestController") ||
      isAdvice
    // A @RestController's or @ResponseBody handler's return value is the response, not a view.
    const bodyOnly = cls.annotations.some(
      (a) => a.name === "RestController" || a.name === "ResponseBody",
    )
    const classLevelModel: TemplateAttribute[] = []
    for (const m of cls.methods) {
      const modelAttr = m.annotations.find((a) => a.name === "ModelAttribute")
      if (
        modelAttr &&
        m.params.every((p) => !p.annotations.some((a) => a.name === "ModelAttribute"))
      ) {
        if (m.returnType.name === "void") {
          // A void @ModelAttribute method adds to the Model it is given.
          for (const a of this.attributesOf(cls, m)) {
            const attr = { ...a, global: isAdvice }
            if (isAdvice) this.globalAttributes.push(attr)
            else classLevelModel.push(attr)
          }
          continue
        }
        const name = modelAttr.value ?? conventionName(m.returnType)
        if (name === undefined) continue
        const attr: TemplateAttribute = {
          name,
          type: m.returnType,
          className: cls.name,
          methodName: m.name,
          filePath: cls.filePath,
          // A name given in the annotation leads to its quotes, like every other key.
          offset: modelAttr.valueOffset ?? m.nameOffset,
          global: isAdvice,
        }
        if (isAdvice) this.globalAttributes.push(attr)
        else classLevelModel.push(attr)
      }
    }
    for (const m of cls.methods) {
      if (
        m.annotations.some(
          (a) =>
            a.name === "ModelAttribute" || a.name === "ExceptionHandler" || a.name === "InitBinder",
        )
      ) {
        continue
      }
      const isHandler = m.annotations.some((a) => MAPPING_ANNOTATIONS.has(a.name))
      const perView = new Map<string, TemplateAttribute[]>()
      // A view rendered many times with the same map gets each name once, not once per call.
      const rendered = new Map<string, Set<string>>()
      for (const call of this.renderCallsOf(m)) {
        const list = perView.get(call.view) ?? []
        const names = rendered.get(call.view) ?? new Set<string>()
        for (const a of call.attributes) {
          if (names.has(a.name)) continue
          names.add(a.name)
          list.push({
            ...a,
            className: cls.name,
            methodName: m.name,
            filePath: cls.filePath,
            global: false,
          })
        }
        perView.set(call.view, list)
        rendered.set(call.view, names)
      }
      // A ModelAndView is rendered even from a @RestController or @ResponseBody handler.
      const rendersBody =
        m.returnType.name !== "ModelAndView" &&
        (bodyOnly || m.annotations.some((a) => a.name === "ResponseBody"))
      if (
        !rendersBody &&
        (isHandler ||
          (isController &&
            (m.returnType.name === "String" || m.returnType.name === "ModelAndView")))
      ) {
        const springAttributes = [...classLevelModel, ...this.attributesOf(cls, m)]
        for (const v of this.springViewNamesOf(m))
          perView.set(v, [...(perView.get(v) ?? []), ...springAttributes])
      }
      for (const [view, attributes] of perView) {
        const list = this.viewAttributes.get(view) ?? []
        const names = this.viewAttributeNames.get(view) ?? new Set<string>()
        this.viewAttributeNames.set(view, names)
        for (const a of attributes) {
          if (names.has(a.name)) continue
          names.add(a.name)
          list.push(a)
        }
        this.viewAttributes.set(view, list)
      }
    }
  }

  /**
   * Explicit render calls used outside Spring MVC: Ktor `PebbleContent("x", mapOf(…))` and
   * `call.respondTemplate("x", …)`, Javalin `ctx.render("x", Map.of(…))`, and plain Pebble
   * `engine.getTemplate("x")` + `template.evaluate(writer, Map.of(…))`.
   */
  private renderCallsOf(
    method: JavaMethod,
  ): { view: string; attributes: { name: string; type: JavaType; offset: number }[] }[] {
    const { masked, code } = this.body(method)
    const kotlin = this.kotlinMethods.has(method)
    const calls: {
      view: string
      attributes: { name: string; type: JavaType; offset: number }[]
    }[] = []
    let pendingTemplate: string | undefined
    const re = /\b(PebbleContent|respondTemplate|render|getTemplate|evaluate|renderTemplate)\s*\(/g
    for (const m of masked.matchAll(re)) {
      const argsStart = m.index + m[0].length
      const argsEnd = closingParen(masked, argsStart - 1)
      if (argsEnd === -1) continue
      const args = splitArgs(masked, argsStart, argsEnd)
      // Ktor's and Javalin's are Kotlin functions, which may name their arguments:
      // `template = "x"` in Ktor, `filePath = "x"` in Javalin.
      const byName = new Map<string, Arg>()
      args.forEach((arg, i) => {
        const named = kotlin
          ? /^([\p{L}_][\p{L}\p{N}_]*)\s*=(?!=)\s*/u.exec(masked.slice(arg.start, arg.end))
          : null
        if (named) byName.set(named[1], { start: arg.start + named[0].length, end: arg.end })
        else if (i < 2) byName.set(i === 0 ? "template" : "model", arg)
      })
      const template = byName.get("template") ?? byName.get("filePath")
      const name = template && stringAt(code, template)
      if (m[1] === "getTemplate") {
        if (name !== undefined) pendingTemplate = name
        continue
      }
      let view: string | undefined
      let mapArg: Arg | undefined
      if (m[1] === "evaluate") {
        view = pendingTemplate
        mapArg = args[1]
      } else {
        if (name === undefined) continue
        view = name
        mapArg = byName.get("model")
      }
      if (!view) continue
      const attributes = mapArg
        ? this.mapEntries(method, mapArg.start, mapArg.end).map(({ at, ...entry }) => ({
            ...entry,
            offset: method.bodyOffset + at,
          }))
        : []
      calls.push({ view, attributes })
    }
    return calls
  }

  /**
   * Entries of the map built by the expression between `start` and `end` in the method body: a
   * map literal, a copy of one, a local map variable initialised and mutated in the method, or a
   * sum of those, as in `mapOf(…) + extra`. A call after the map that keeps its keys, such as
   * `.toMutableMap()`, is followed; after any other call the result may not be a map at all, so
   * it gives nothing. Each entry's `at` is where its key starts in the body, inside the quotes.
   */
  private mapEntries(method: JavaMethod, start: number, end: number, depth = 0): MapEntry[] {
    if (depth > 3) return []
    const { masked } = this.body(method)
    const arg = trimArg(masked, { start, end })
    if (arg.start >= arg.end) return []
    const operands = splitArgs(masked, arg.start, arg.end, "+")
    if (operands.length > 1) {
      // A literal among them makes it arithmetic or a string, as in `"a" + suffix`.
      if (operands.some((o) => /^["'\d]/.test(masked[o.start]))) return []
      const sum = new Entries()
      for (const o of operands) sum.add(this.mapOrPairEntries(method, o, depth + 1))
      return sum.list
    }
    const at = (re: RegExp) => {
      re.lastIndex = arg.start
      return re.exec(masked)
    }
    let entries: MapEntry[]
    let next: number
    // After `new X()`, a Java anonymous subclass may follow, as in double-brace initialisation.
    let constructed = false
    const factory = at(MAP_FACTORY)
    const copy = factory ? null : at(MAP_COPY)
    const modelMap = factory || copy ? null : at(MODEL_MAP)
    const build = factory || copy || modelMap ? null : at(BUILD_MAP)
    if (build) {
      const open = arg.start + build[0].length - 1
      const close = matchBrace(masked, open)
      if (close === -1 || close >= arg.end) return []
      entries = this.blockEntries(method, open, close, "this", depth + 1, false)
      next = close + 1
    } else if (factory || copy || modelMap || masked[arg.start] === "(") {
      const head = factory ?? copy ?? modelMap
      const open = head ? arg.start + head[0].length - 1 : arg.start
      if (masked[open] !== "(") return []
      const close = closingParen(masked, open)
      if (close === -1 || close >= arg.end) return []
      if (factory) {
        const kind = factory[1] ?? (PAIR_FACTORY.test(factory[0]) ? "pairs" : undefined)
        entries = this.factoryEntries(method, kind, open, close)
      } else if (copy || modelMap) {
        constructed = /^new\b/.test(head?.[0] ?? "")
        const args = splitArgs(masked, open + 1, close)
        if (copy)
          entries =
            args.length === 1 ? this.mapEntries(method, args[0].start, args[0].end, depth + 1) : []
        // `new ModelMap("name", value)` holds that one attribute.
        else entries = args.length === 2 ? this.keyValueEntries(method, args[0], args[1]) : []
      } else entries = this.mapEntries(method, open + 1, close, depth + 1)
      next = close + 1
    } else {
      const name = at(NAME_AT)
      if (!name) return []
      entries = this.localMapEntries(method, name[0], depth)
      next = arg.start + name[0].length
    }
    // Filled only when something adds to the map: `entries` may be a local map's, which are shared.
    let added: Entries | undefined
    const add = (more: readonly MapEntry[]) => {
      if (!added) {
        added = new Entries()
        added.add(entries)
      }
      added.add(more)
    }
    const after = (re: RegExp) => {
      re.lastIndex = next
      return re.exec(masked)
    }
    while (next < arg.end) {
      const body = constructed ? after(ANONYMOUS_BODY) : null
      constructed = false
      const keep = body ? null : after(MAP_KEEP)
      const block = body || keep ? null : after(MAP_BLOCK)
      const call = body || keep || block ? null : after(MAP_CALL)
      if (body || block) {
        const open = next + (body ?? block)![0].length - 1
        const close = matchBrace(masked, open)
        if (close === -1 || close >= arg.end) return []
        const receiver = block?.[1] === "also" ? "it" : "this"
        add(this.blockEntries(method, open, close, receiver, depth + 1, !!body))
        next = close + 1
        continue
      }
      if (!keep && !call) return []
      const open = next + (keep ?? call)![0].length - 1
      const close = closingParen(masked, open)
      if (close === -1 || close >= arg.end) return []
      if (call) {
        const args = splitArgs(masked, open + 1, close)
        if (call[1] === "addAttribute") {
          if (args.length === 2) add(this.keyValueEntries(method, args[0], args[1]))
        } else if (call[1] === "plus") {
          add(this.mapOrPairEntries(method, { start: open + 1, end: close }, depth + 1))
        } else if (args.length === 1) {
          add(this.mapEntries(method, args[0].start, args[0].end, depth + 1))
        }
      }
      next = close + 1
    }
    return added ? added.list : entries
  }

  /** The entry `key` → `value` when the key is a string literal. */
  private keyValueEntries(method: JavaMethod, key: Arg, value: Arg): MapEntry[] {
    const { code } = this.body(method)
    const name = stringAt(code, key)
    if (name === undefined) return []
    return [
      { name, type: this.typeAt(code, value, this.ownerOf(method), method), at: key.start + 1 },
    ]
  }

  /**
   * Entries put into a map by the statements of the block between the braces at `open` and
   * `close`: a `buildMap { … }` or an `apply { … }`, whose receiver is `this`, an `also { … }`,
   * whose receiver is `it`, or a Java anonymous subclass's body, whose `{ … }` initializers are
   * read the same way (`initializers`). Nested blocks and brackets are skipped whole, since what
   * is put there goes into another map or none, so each part of the block is read once.
   */
  private blockEntries(
    method: JavaMethod,
    open: number,
    close: number,
    receiver: "this" | "it",
    depth: number,
    initializers: boolean,
  ): MapEntry[] {
    if (depth > 3) return []
    const { masked } = this.body(method)
    const out = new Entries()
    const statement = receiver === "this" ? BLOCK_THIS : BLOCK_IT
    // What came last before a `{`, to tell a control-flow block, whose statements are this
    // block's own, from a lambda or a class body, which is skipped: `control` after `if (…)`,
    // `for (…)` and the like, `arrow` after a `->`, `start` where a statement starts, as after
    // `;`, `{` or `}`, where a `{` in Java opens a block that runs in place.
    const java = !this.kotlinMethods.has(method)
    let last = "start" as "word" | "control" | "arrow" | "start" | "other"
    let word = ""
    // For each control-flow block read into: whether it is a `switch` or `when` body, where a
    // `->` before a block starts a branch; elsewhere it starts a lambda's body.
    const opened: boolean[] = []
    let i = open + 1
    while (i < close) {
      const ch = masked[i]
      if (ch === "{") {
        // In Kotlin a `{` where a statement starts is a lambda, which doesn't run.
        const control =
          last === "control" ||
          (last === "word" && CONTROL_BLOCK.has(word)) ||
          (last === "arrow" && opened[opened.length - 1] === true) ||
          (last === "start" && java)
        const branches =
          (last === "control" && (word === "switch" || word === "when")) ||
          (last === "word" && word === "when")
        // In an anonymous class's body, a block where a member starts is an initializer, which
        // runs; one after a method's `(…)`, a field's `=` or a `->` is a body that doesn't.
        const initializer = initializers && last === "start"
        last = "other"
        if (control && !initializers) {
          // Read on into it; its `}` ends it below.
          opened.push(branches)
          last = "start"
          i++
          continue
        }
        const end = matchBrace(masked, i)
        if (end === -1 || end > close) break
        if (initializer) out.add(this.blockEntries(method, i, end, receiver, depth, false))
        // A Java block ends its statement or member, as `}` does.
        if (java) last = "start"
        i = end + 1
        continue
      }
      if (ch === "(" || ch === "[") {
        const end = closingBracket(masked, i)
        if (end === -1 || end > close) break
        last = ch === "(" && last === "word" && CONTROL_CONDITION.has(word) ? "control" : "other"
        i = end + 1
        continue
      }
      if (/\s/.test(ch)) {
        i++
        continue
      }
      if (ch === "}") {
        // Only a block read into ends here; the others were skipped whole.
        opened.pop()
        last = "start"
        i++
        continue
      }
      if (
        !NAME_PART.test(ch) ||
        (i > 0 && (NAME_PART.test(masked[i - 1]) || masked[i - 1] === "."))
      ) {
        // A Java statement may follow a `:`, as in `case 1: { … }`.
        last =
          ch === ">" && masked[i - 1] === "-"
            ? "arrow"
            : ch === ";" || (ch === ":" && java)
              ? "start"
              : "other"
        i++
        continue
      }
      statement.lastIndex = i
      const m = statement.exec(masked)
      if (!m) {
        NAME_AT.lastIndex = i
        const name = NAME_AT.exec(masked)?.[0] ?? ""
        last = name ? "word" : "other"
        word = name
        i += name.length || 1
        continue
      }
      last = "other"
      if (m[2] !== undefined) {
        // `this["key"] = value`, `it["key"] = value`
        const q = i + m[0].indexOf('"') + 1
        const from = i + m[0].length
        const end = Math.min(statementEnd(masked, from), close)
        out.add(
          this.keyValueEntries(
            method,
            { start: q - 1, end: q + m[2].length + 1 },
            { start: from, end },
          ),
        )
        i = Math.max(end, from)
        continue
      }
      const argsStart = i + m[0].length
      const argsEnd = closingParen(masked, argsStart - 1)
      if (argsEnd === -1 || argsEnd > close) break
      const args = splitArgs(masked, argsStart, argsEnd)
      if (m[1] === "put") {
        if (args.length === 2) out.add(this.keyValueEntries(method, args[0], args[1]))
      } else if (args.length === 1) {
        out.add(this.mapEntries(method, args[0].start, args[0].end, depth + 1))
      }
      i = argsEnd + 1
    }
    return out.list
  }

  /** Entries of a map, or the one entry of a Kotlin pair such as `"k" to v` added to a map. */
  private mapOrPairEntries(method: JavaMethod, arg: Arg, depth: number): MapEntry[] {
    if (this.kotlinMethods.has(method)) {
      const { masked } = this.body(method)
      let { start, end } = trimArg(masked, arg)
      // A pair in brackets: `m + ("k" to v)`. Each layer is matched with a scan, so only a few
      // are taken off.
      for (
        let layer = 0;
        layer < MAX_PAIR_BRACKETS &&
        masked[start] === "(" &&
        closingParen(masked, start) === end - 1;
        layer++
      )
        ({ start, end } = trimArg(masked, { start: start + 1, end: end - 1 }))
      const pair = this.pairEntry(method, { start, end })
      if (pair) return [pair]
    }
    return this.mapEntries(method, arg.start, arg.end, depth)
  }

  /** The entry of a Kotlin pair `"k" to v` that makes up `arg`, if it is one. */
  private pairEntry(method: JavaMethod, arg: Arg): MapEntry | undefined {
    const { masked, code } = this.body(method)
    PAIR_CALL.lastIndex = arg.start
    const call = PAIR_CALL.exec(masked)
    if (call) {
      // `Pair("k", v)`, the pair `"k" to v` builds.
      const open = arg.start + call[0].length - 1
      if (closingParen(masked, open) !== arg.end - 1) return undefined
      const args = splitArgs(masked, open + 1, arg.end - 1)
      return args.length === 2 ? this.keyValueEntries(method, args[0], args[1])[0] : undefined
    }
    // `to` is an infix call, which needs no space after a string: `"a"to 1`.
    const pair = /^("[^"]*")(\s*to(?![\p{L}\p{N}_])\s*)[\s\S]/u.exec(code.slice(arg.start, arg.end))
    if (!pair) return undefined
    const valueStart = arg.start + pair[1].length + pair[2].length
    return {
      name: pair[1].slice(1, -1),
      type: this.typeAt(code, { start: valueStart, end: arg.end }, this.ownerOf(method), method),
      at: arg.start + 1,
    }
  }

  /** Entries of the map factory whose arguments are between `open` and `close`. */
  private factoryEntries(
    method: JavaMethod,
    kind: string | undefined,
    open: number,
    close: number,
  ): MapEntry[] {
    const cls = this.ownerOf(method)
    const { masked, code } = this.body(method)
    const out: MapEntry[] = []
    const push = (key: Arg, value: Arg) => {
      const name = stringAt(code, key)
      if (name !== undefined)
        out.push({ name, type: this.typeAt(code, value, cls, method), at: key.start + 1 })
    }
    const parts = splitArgs(masked, open + 1, close)
    if (kind === "ofEntries") {
      for (const p of parts) {
        MAP_ENTRY.lastIndex = p.start
        const entry = MAP_ENTRY.exec(masked)
        if (!entry) continue
        const entryOpen = p.start + entry[0].length - 1
        if (closingParen(masked, entryOpen) !== p.end - 1) continue
        const [key, value, ...rest] = splitArgs(masked, entryOpen + 1, p.end - 1)
        if (value && rest.length === 0) push(key, value)
      }
      return out
    }
    // Kotlin's map builders take pairs, `"k" to v` or `Pair("k", v)`; Java's take keys and
    // values, so there a `to` or a Pair is only a value.
    if (kind === "pairs") {
      for (const p of parts) {
        const pair = this.pairEntry(method, p)
        if (pair) out.push(pair)
      }
      return out
    }
    for (let i = 0; i + 1 < parts.length; i += 2) push(parts[i], parts[i + 1])
    return out
  }

  /** Entries of the local map variable `name`: its initializer, and what is put into it. */
  private localMapEntries(method: JavaMethod, name: string, depth: number): MapEntry[] {
    const cls = this.ownerOf(method)
    const body = this.body(method)
    const { masked, code } = body
    const key = `${depth}:${name}`
    const known = body.maps.get(key)
    if (known) return known
    // Each place the name is used is looked at once per name, so many maps stay linear.
    // Each list holds a key once, so a map added to itself doesn't grow.
    const inits = new Entries()
    const indexed = new Entries()
    const puts = new Entries()
    let initialised = false
    for (const at of namesOf(body).get(name) ?? []) {
      const after = at + name.length
      if (!initialised) {
        MAP_INIT.lastIndex = after
        const init = MAP_INIT.exec(masked)
        if (init) {
          initialised = true
          const from = after + init[0].length
          inits.add(this.mapEntries(method, from, statementEnd(masked, from), depth + 1))
          continue
        }
      }
      MAP_INDEX.lastIndex = after
      const index = MAP_INDEX.exec(masked)
      if (index) {
        const q = after + index[0].indexOf('"') + 1
        const from = after + index[0].length
        indexed.add([
          {
            name: method.body.slice(q, q + index[1].length),
            type: this.typeAt(code, { start: from, end: statementEnd(masked, from) }, cls, method),
            at: q,
          },
        ])
        continue
      }
      MAP_PUT.lastIndex = after
      const put = MAP_PUT.exec(masked)
      if (put) {
        const argsStart = after + put[0].length
        const argsEnd = closingParen(masked, argsStart - 1)
        if (argsEnd === -1) continue
        const [k, v] = splitArgs(masked, argsStart, argsEnd)
        const name = k ? stringAt(code, k) : undefined
        if (name !== undefined && v)
          puts.add([{ name, type: this.typeAt(code, v, cls, method), at: k.start + 1 }])
        continue
      }
      // `m += "k" to v` or `m += mapOf(…)` in Kotlin, `m.putAll(…)` in either.
      MAP_ADD.lastIndex = after
      const add = MAP_ADD.exec(masked)
      if (add) {
        const from = after + add[0].length
        puts.add(
          this.mapOrPairEntries(
            method,
            { start: from, end: statementEnd(masked, from) },
            depth + 1,
          ),
        )
        continue
      }
      MAP_PUT_ALL.lastIndex = after
      const putAll = MAP_PUT_ALL.exec(masked)
      if (putAll) {
        const argsStart = after + putAll[0].length
        const argsEnd = closingParen(masked, argsStart - 1)
        if (argsEnd !== -1) puts.add(this.mapEntries(method, argsStart, argsEnd, depth + 1))
      }
    }
    const all = new Entries()
    all.add(inits.list)
    all.add(indexed.list)
    all.add(puts.list)
    body.maps.set(key, all.list)
    return all.list
  }

  /** The type of the expression at `arg` in a method body, or `Object`. */
  private typeAt(code: string, arg: Arg, cls: JavaClass, method: JavaMethod): JavaType {
    return this.inferType(code.slice(arg.start, arg.end), cls, method) ?? parseType("Object")
  }

  private ownerOf(method: JavaMethod): JavaClass {
    const owner = this.owners.get(method)
    if (owner) return owner
    return {
      name: "",
      fqn: "",
      kind: "class",
      annotations: [],
      modifiers: [],
      interfaces: [],
      fields: [],
      methods: [],
      recordComponents: [],
      nameOffset: 0,
      filePath: "",
    }
  }

  private springViewNamesOf(method: JavaMethod): string[] {
    const masked = this.mask(method)
    const out = new Set<string>()
    for (const lit of stringLiterals(method.body)) {
      const before = masked.slice(Math.max(0, lit.start - 40), lit.start)
      const isView =
        /\breturn\s*\(?\s*$/.test(before) ||
        /(new\s+)?ModelAndView\s*\(\s*$/.test(before) ||
        /\.setViewName\s*\(\s*$/.test(before) ||
        /\bview\s*=\s*$/.test(before)
      if (!isView) continue
      if (/^(redirect|forward):/.test(lit.value) || lit.value.includes(" ")) continue
      out.add(lit.value)
    }
    // `String view = "x"; … return view;` is covered by the `view =` heuristic above.
    return [...out]
  }

  private attributesOf(cls: JavaClass, method: JavaMethod): TemplateAttribute[] {
    const out: TemplateAttribute[] = []
    const { masked, code } = this.body(method)
    const attribute = (entry: MapEntry): TemplateAttribute => ({
      name: entry.name,
      type: entry.type,
      className: cls.name,
      methodName: method.name,
      filePath: cls.filePath,
      offset: method.bodyOffset + entry.at,
      global: false,
    })
    const typeOf = (value: Arg) => this.typeAt(code, value, cls, method)
    const keyAt = (key: Arg) => stringAt(code, key)
    // Each name once, and each map expression read once: the same map passed many times would
    // otherwise give its keys once per call.
    const names = new Set<string>()
    const readMaps = new Set<string>()
    const add = (a: TemplateAttribute) => {
      if (names.has(a.name)) return
      names.add(a.name)
      out.push(a)
    }
    const addMap = (arg: Arg) => {
      const text = code.slice(arg.start, arg.end)
      if (readMaps.has(text)) return
      readMaps.add(text)
      for (const entry of this.mapEntries(method, arg.start, arg.end))
        if (!names.has(entry.name)) add(attribute(entry))
    }
    for (const p of method.params) {
      const ann = p.annotations.find((a) => a.name === "ModelAttribute")
      const name = ann && (ann.value ?? conventionName(p.type))
      if (name !== undefined)
        add({
          name,
          type: p.type,
          className: cls.name,
          methodName: method.name,
          filePath: cls.filePath,
          offset: ann?.valueOffset ?? p.nameOffset,
          global: false,
        })
    }
    for (const m of masked.matchAll(/\b(model|mav|modelAndView)\s*\[\s*"(_*)"\s*\]\s*=\s*/g)) {
      const q = m.index + m[0].indexOf('"') + 1
      const from = m.index + m[0].length
      add(
        attribute({
          name: method.body.slice(q, q + m[2].length),
          type: typeOf({ start: from, end: statementEnd(masked, from) }),
          at: q,
        }),
      )
    }
    for (const m of masked.matchAll(/ModelAndView\s*\(/g)) {
      const argsStart = m.index + m[0].length
      const argsEnd = closingParen(masked, argsStart - 1)
      if (argsEnd === -1) continue
      const args = splitArgs(masked, argsStart, argsEnd)
      // ModelAndView(view, "name", object): one attribute.
      const single = args.length === 3 ? keyAt(args[1]) : undefined
      if (single !== undefined) {
        add(attribute({ name: single, type: typeOf(args[2]), at: args[1].start + 1 }))
        continue
      }
      if (args[1]) addMap(args[1])
    }
    const kotlin = this.kotlinMethods.has(method)
    const re =
      /(\.\s*)?(addAttribute|put|addObject|addAttributeIfAbsent|addAllAttributes|mergeAttributes|addAllObjects|putAll)\s*\(/g
    for (const m of masked.matchAll(re)) {
      // Without a receiver only in Kotlin, as in `model.apply { addAttribute(…) }` or
      // `with(model) { … }`, and only for the model's own methods, not a map's `put`.
      if (
        !m[1] &&
        (!kotlin || m[2].startsWith("put") || (m.index > 0 && NAME_PART.test(masked[m.index - 1])))
      )
        continue
      const argsStart = m.index + m[0].length
      const argsEnd = closingParen(masked, argsStart - 1)
      if (argsEnd === -1) continue
      const args = splitArgs(masked, argsStart, argsEnd)
      if (/^(addAll|merge|putAll)/.test(m[2])) {
        // A map's keys; a collection would get generated names, which are not guessed.
        if (args.length === 1) addMap(args[0])
        continue
      }
      if (args.length < 2) continue
      const name = keyAt(args[0])
      if (name === undefined) continue
      add(attribute({ name, type: typeOf(args[1]), at: args[0].start + 1 }))
    }
    return out
  }

  /** Best-effort type of an expression inside a method body. */
  inferType(expr: string, cls: JavaClass, method: JavaMethod, depth = 0): JavaType | undefined {
    const e = expr.trim()
    if (!e || depth > 5) return undefined
    if (/^"/.test(e)) return parseType("String")
    if (/^(true|false)$/.test(e)) return parseType("Boolean")
    if (/^-?\d+L$/.test(e)) return parseType("Long")
    if (/^-?\d+$/.test(e)) return parseType("Integer")
    if (/^-?\d*\.\d+/.test(e)) return parseType("Double")
    const ctor = /^new\s+([\p{L}\p{N}\p{M}_$.<>, ]+?)\s*[[(]/u.exec(e)
    if (ctor) return parseType(ctor[1].replace(/<>$/, ""))
    const ktCtor = /^(\p{Lu}[\p{L}\p{N}\p{M}_.]*(?:<[^>]*>)?)\s*\(/u.exec(e)
    if (ktCtor && this.classNamed(ktCtor[1].replace(/<.*$/, ""))) return parseType(ktCtor[1])
    const ktFactory =
      /^(listOf|mutableListOf|arrayListOf|setOf|mutableSetOf)\s*\(([\s\S]*)\)$/.exec(e)
    if (ktFactory) {
      const first = splitTopLevel(ktFactory[2])[0]
      const element = first ? this.inferType(first, cls, method, depth + 1) : undefined
      const container = ktFactory[1].toLowerCase().includes("set") ? "Set" : "List"
      return parseType(`${container}<${element?.raw ?? "Object"}>`)
    }
    const factory = /^(List|Arrays|Set|Stream)\.(of|asList)\s*\(([\s\S]*)\)$/.exec(e)
    if (factory) {
      const first = splitTopLevel(factory[3])[0]
      const element = first ? this.inferType(first, cls, method, depth + 1) : undefined
      const container = factory[1] === "Set" ? "Set" : "List"
      return parseType(`${container}<${element?.raw ?? "Object"}>`)
    }
    MAP_FACTORY.lastIndex = 0
    if (MAP_FACTORY.test(e)) return parseType("Map<Object, Object>")
    // trailing method call chain: base.method(...)
    const call = splitCall(e)
    if (call) {
      const baseType = this.inferType(call.base, cls, method, depth + 1)
      const target = baseType ? this.classNamed(baseType.name) : undefined
      const m = target?.methods.find((x) => x.name === call.name)
      if (m) return m.returnType
      if (baseType && /^(get|is|has)\p{Lu}/u.test(call.name)) {
        return this.propertiesOf(baseType).find(
          (p) => p.name === lowerFirst(call.name.replace(/^(get|is|has)/, "")),
        )?.type
      }
      if (
        baseType &&
        (call.name === "stream" ||
          call.name === "toList" ||
          call.name === "collect" ||
          call.name === "sorted" ||
          call.name === "filter")
      )
        return baseType
      if (
        baseType?.name === "Optional" &&
        ["orElseThrow", "orElse", "get", "orElseGet"].includes(call.name)
      )
        return baseType.args[0]
      if (baseType?.name === "Map" && call.name === "get") return baseType.args[1]
      if (
        baseType &&
        COLLECTIONS.has(baseType.name) &&
        ["get", "getFirst", "getLast", "iterator"].includes(call.name)
      )
        return baseType.args[0]
      return undefined
    }
    const member = /^([\s\S]+?)\.([\p{L}_$][\p{L}\p{N}\p{M}_$]*)$/u.exec(e)
    if (member) {
      const baseType = this.inferType(member[1], cls, method, depth + 1)
      return baseType
        ? this.propertiesOf(baseType).find((p) => p.name === member[2])?.type
        : undefined
    }
    if (/^[\p{L}_$][\p{L}\p{N}\p{M}_$]*$/u.test(e)) {
      if (e === "this") return parseType(cls.name)
      const param = method.params.find((p) => p.name === e)
      if (param) return param.type
      const local = this.localVariableType(e, cls, method, depth)
      if (local) return local
      const field = cls.fields.find((f) => f.name === e)
      if (field) return field.type
      // A class name used statically
      if (/^[A-Z]/.test(e) && this.classNamed(e)) return parseType(e)
    }
    return undefined
  }

  private localVariableType(
    name: string,
    cls: JavaClass,
    method: JavaMethod,
    depth: number,
  ): JavaType | undefined {
    const masked = this.mask(method)
    // A name may hold `$`, which a pattern reads as the end of the line.
    const pattern = name.replaceAll("$", "\\$")
    // The first declaration of the name counts, wherever the name is used: telling scopes apart
    // would take more than a pattern, so a name declared again in a later block keeps the first
    // one's type.
    const kotlin = this.kotlinMethods.has(method)
    // A for-each variable: Java's `for (Type name : items)` or `for (var name : items)`, Kotlin's
    // `for (name in items)` or `for (name: Type in items)`. Without a type, it is the items'
    // element type.
    const loop = (
      kotlin
        ? new RegExp(`\\bfor\\s*\\(\\s*${pattern}\\s*(?::\\s*([^()]+?))?\\s+in\\b`, "u")
        : new RegExp(
            `\\bfor\\s*\\(\\s*(?:(?:final|@[\\p{L}_$][\\p{L}\\p{N}_$.]*(?:\\s*\\([^()]*\\))?)\\s+)*([\\p{L}_$][\\p{L}\\p{N}\\p{M}_$<>,.\\[\\] ?]*?)\\s+${pattern}\\s*:`,
            "u",
          )
    ).exec(masked)
    // Kotlin: `val name: Type = …`, `val name = expr` (the `=` may start the next line), or
    // `val name: Type` set later, when no `=` comes before the next statement. Java's `var` is
    // read here too, always with its `=`. A type ends at its line, `;`, a bracket or a brace.
    let kt: RegExpExecArray | undefined
    for (const m of masked.matchAll(
      new RegExp(
        `\\b(?:val|var)\\s+${pattern}[ \\t]*(?::[ \\t]*((?:[^=\\r\\n;(){}]|\\([^=\\r\\n;(){}]*\\))+?))?\\s*(?:(=)\\s*|(?=[\\r\\n;}]|$))`,
        "gu",
      ),
    )) {
      if (kotlin || m[2]) {
        kt = m
        break
      }
    }
    if (loop && (!kt || loop.index < kt.index)) {
      const typeText = loop[1]?.trim()
      if (typeText && typeText !== "var") return parseType(typeText.replace(/\?/g, ""))
      const open = masked.indexOf("(", loop.index)
      const close = closingParen(masked, open)
      if (close === -1) return undefined
      const from = loop.index + loop[0].length
      const items = this.inferType(method.body.slice(from, close), cls, method, depth + 1)
      return this.elementType(items)
    }
    if (kt) {
      if (kt[1]) return parseType(kt[1].replace(/\?/g, "").trim())
      if (!kt[2]) return undefined
      const end = statementEnd(masked, kt.index + kt[0].length)
      return this.inferType(method.body.slice(kt.index + kt[0].length, end), cls, method, depth + 1)
    }
    const re = new RegExp(
      `(?:^|[;{}(\\s])(?:final\\s+)?([\\p{L}_$][\\p{L}\\p{N}\\p{M}_$<>,.\\[\\] ?]*?)\\s+${pattern}\\s*(=|:|;)`,
      "gu",
    )
    for (const m of masked.matchAll(re)) {
      const typeText = m[1].trim()
      // `return u;`, `case u:`, `do u = next();` and the like declare nothing.
      if (!NOT_A_TYPE.has(typeText)) return parseType(typeText)
    }
    return undefined
  }

  // ----- Pebble extensions -----

  // Registrations in extensions: filters.put("name", new NameFilter())
  private collectRegistrations(cls: JavaClass) {
    const registrations = new Map<
      string,
      { kind: JavaExtensionEntry["kind"]; name: string; className: string; offset: number }
    >()
    for (const m of cls.methods) {
      const k =
        m.name === "getFilters"
          ? "filter"
          : m.name === "getFunctions"
            ? "function"
            : m.name === "getTests"
              ? "test"
              : undefined
      if (!k) continue
      const masked = this.mask(m)
      for (const r of masked.matchAll(
        /\.put\s*\(\s*"(_*)"\s*,\s*new\s+([\p{L}_$][\p{L}\p{N}\p{M}_$.]*)/gu,
      )) {
        const name = m.body.slice(
          r.index + r[0].indexOf('"') + 1,
          r.index + r[0].indexOf('"') + 1 + r[1].length,
        )
        registrations.set(`${k}:${name}`, {
          kind: k,
          name,
          className: r[2].split(".").pop() ?? r[2],
          offset: m.bodyOffset + r.index,
        })
      }
      for (const r of masked.matchAll(/Map\.of\s*\(([\s\S]*?)\)/g)) {
        const entries = splitTopLevel(
          m.body.slice(r.index + r[0].indexOf("(") + 1, r.index + r[0].length - 1),
        )
        for (let i = 0; i + 1 < entries.length; i += 2) {
          const nameLit = /^"([^"]*)"$/.exec(entries[i])
          const ctor = /new\s+([\p{L}_$][\p{L}\p{N}\p{M}_$.]*)/u.exec(entries[i + 1])
          if (nameLit && ctor)
            registrations.set(`${k}:${nameLit[1]}`, {
              kind: k,
              name: nameLit[1],
              className: ctor[1].split(".").pop() ?? ctor[1],
              offset: m.bodyOffset + r.index,
            })
        }
      }
    }
    for (const reg of registrations.values()) {
      const impl = this.classNamed(reg.className)
      this.extensions.push({
        kind: reg.kind,
        name: reg.name,
        params: impl ? argumentNamesOf(impl) : [],
        className: reg.className,
        filePath: impl?.filePath ?? cls.filePath,
        offset: impl?.nameOffset ?? reg.offset,
      })
    }
  }

  private collectImplementation(cls: JavaClass, file: JavaFile) {
    // `Function` may be java.util.function.Function, which is no Pebble extension. Java's rules
    // decide: a qualified name, then a single-type import, then a wildcard one. Pebble's Function
    // takes no type arguments, so one written with them is the JDK's.
    const jdkFunction = (t: JavaType) => {
      if (t.args.length > 0) return true
      if (t.raw.includes(".")) return t.raw.startsWith("java.util.function.")
      const single = file.imports.find((i) => i.endsWith(".Function"))
      if (single) return single === "java.util.function.Function"
      return (
        file.imports.includes("java.util.function.*") &&
        !file.imports.some((i) => i.endsWith(".pebble.extension.*"))
      )
    }
    const pebbleType = (t: JavaType) => !(t.name === "Function" && jdkFunction(t))
    const implementsAny = (names: string[]) =>
      cls.interfaces.some((i) => names.includes(i.name) && pebbleType(i)) ||
      (cls.superclass && names.includes(cls.superclass.name) && pebbleType(cls.superclass))
    const kind: JavaExtensionEntry["kind"] | undefined = implementsAny(["Filter"])
      ? "filter"
      : implementsAny(["Function"])
        ? "function"
        : implementsAny(["Test"])
          ? "test"
          : undefined
    if (kind && !this.extensions.some((e) => e.className === cls.name)) {
      // Unregistered implementation: derive the name from the class name (MoneyFilter -> money)
      const derived = lowerFirst(cls.name.replace(/(Filter|Function|Test)$/, ""))
      const nameField = cls.fields.find((f) => /NAME$/.test(f.name) && f.initializer)
      const literal = nameField?.initializer
        ? /"([^"]*)"/.exec(nameField.initializer)?.[1]
        : undefined
      this.extensions.push({
        kind,
        name: literal ?? derived,
        params: argumentNamesOf(cls),
        className: cls.name,
        filePath: cls.filePath,
        offset: cls.nameOffset,
      })
    }
  }
}

/** A method body as the attribute search reads it. */
interface Body {
  /** Comments and string contents masked. */
  masked: string
  /** The body with its comments blanked and its strings kept. */
  code: string
  /** Where each name starts, once looked for. */
  names?: Map<string, number[]>
  /** Entries of the local maps looked up so far, by depth and name. */
  maps: Map<string, MapEntry[]>
}

/** An entry of a map literal, with where its key starts in the method body, inside the quotes. */
interface MapEntry {
  name: string
  type: JavaType
  at: number
}

/** Entries of a map, each key once: the first entry added for a key is kept. */
class Entries {
  readonly list: MapEntry[] = []
  private readonly names = new Set<string>()

  add(entries: readonly MapEntry[]) {
    for (const entry of entries) {
      if (this.names.has(entry.name)) continue
      this.names.add(entry.name)
      this.list.push(entry)
    }
  }
}

/** A piece of a method body, from `start` up to `end`. */
export interface Arg {
  start: number
  end: number
}

/** Type arguments, nested up to three levels: `<String, List<Item>>`. */
const TYPE_ARGS = String.raw`<(?:[^<>()]|<(?:[^<>()]|<[^<>()]*>)*>)*>`
/**
 * The start of a call that builds a map from its arguments, up to its `(`: `Map.of(`,
 * `Map.<String, Object>of(`, `Map.ofEntries(`, Guava's `ImmutableMap.of(`,
 * `Collections.singletonMap(`, Kotlin's `mapOf<String, Any>(` and the like, and Javalin's
 * `model(`. The first group is `ofEntries` for a map built from entries.
 */
const MAP_FACTORY = new RegExp(
  String.raw`(?:(?:java\.util\.)?(?:Map|ImmutableMap)\s*\.\s*(?:${TYPE_ARGS}\s*)?(of|ofEntries)|(?:Collections\s*\.\s*(?:${TYPE_ARGS}\s*)?)?singletonMap|(?:mapOf|mutableMapOf|hashMapOf|linkedMapOf|sortedMapOf)\s*(?:${TYPE_ARGS}\s*)?|model)\s*\(`,
  "y",
)
/**
 * The start of a copy of a map, up to its `(`: `new HashMap<>(`, Kotlin's `HashMap(`,
 * `Map.copyOf(` and Guava's `ImmutableMap.copyOf(`.
 */
const MAP_COPY = new RegExp(
  String.raw`(?:new\s+)?(?:java\.util\.)?(?:HashMap|LinkedHashMap|TreeMap|ConcurrentHashMap)\s*(?:${TYPE_ARGS}\s*)?\(|(?:java\.util\.)?(?:Map|ImmutableMap)\s*\.\s*copyOf\s*\(`,
  "y",
)
/**
 * After a map, up to its `(`: a call that gives a map with at least the same keys, such as
 * `.toMutableMap()`, or `.toMap(destination)`, which puts them into the destination.
 */
const MAP_KEEP = /\s*\??\.\s*(?:toMap|toMutableMap|toSortedMap)\s*\(/y
/** How many brackets around a pair added to a map are taken off. */
const MAX_PAIR_BRACKETS = 3
/** After a local map's name: Kotlin's `+=`, which adds a map or a pair to it. */
const MAP_ADD = /\s*\+=\s*/y
/** After a local map's name: `.putAll(`. */
const MAP_PUT_ALL = /\.putAll\s*\(/y
/**
 * After a map, up to its `(`: a call that adds to it, such as Kotlin's `.plus(…)` or a
 * `ModelMap`'s `.addAttribute(…)`, `.addAllAttributes(…)` and `.mergeAttributes(…)`.
 */
const MAP_CALL = /\s*\??\.\s*(plus|addAttribute|addAllAttributes|mergeAttributes)\s*\(/y
/** After a map, up to its `{`: Kotlin's `.apply {` or `.also {`. */
const MAP_BLOCK = /\s*\??\.\s*(apply|also)\s*\{/y
/** After `new X()`: the `{` of an anonymous subclass's body. */
const ANONYMOUS_BODY = /\s*\{/y
/** The start of a `ModelMap`, up to its `(`. */
const MODEL_MAP = /(?:new\s+)?(?:org\.springframework\.ui\.)?ModelMap\s*\(/y
/** The start of Kotlin's `buildMap<K, V>(capacity) {`, up to its `{`. */
const BUILD_MAP = new RegExp(String.raw`buildMap\s*(?:${TYPE_ARGS}\s*)?(?:\([^()]*\)\s*)?\{`, "y")
/** `Pair(`, as in `Pair("k", v)`. */
const PAIR_CALL = /(?:kotlin\s*\.\s*)?Pair\s*\(/y
/**
 * At the start of a statement in a block whose receiver is the map: `put(`, `putAll(`,
 * `this.put(`, or `this["key"] = `.
 */
const BLOCK_THIS = /(?:this\s*\.\s*)?(put|putAll)\s*\(|this\s*\[\s*"(_*)"\s*\]\s*=\s*/y
/** The same in an `also` block: `it.put(`, `it.putAll(`, or `it["key"] = `. */
const BLOCK_IT = /it\s*\.\s*(put|putAll)\s*\(|it\s*\[\s*"(_*)"\s*\]\s*=\s*/y
/** Words whose `(…)` a control-flow block follows: `if (c) {`. */
const CONTROL_CONDITION = new Set(["if", "for", "while", "catch", "switch", "synchronized", "when"])
/** Words a control-flow block follows directly: `else {`, Kotlin's `when {`. */
const CONTROL_BLOCK = new Set(["else", "do", "try", "finally", "when"])

/** Words that may stand where a local's type would, as in `return u;`, but declare nothing. */
const NOT_A_TYPE = new Set([
  "return",
  "throw",
  "new",
  "else",
  "case",
  "assert",
  "yield",
  "do",
  "import",
  "val",
  "var",
])

/** Kotlin's map builders, which take pairs. */
const PAIR_FACTORY = /^(?:mapOf|mutableMapOf|hashMapOf|linkedMapOf|sortedMapOf)\b/
/** A name at a position. */
const NAME_AT = /[\p{L}_$][\p{L}\p{N}\p{M}_$]*/uy
/** `Map.entry(` or a statically imported `entry(`. */
const MAP_ENTRY = /(?:(?:java\.util\.)?Map\s*\.\s*)?entry\s*\(/y
/** After a local map's name: its initializer, as in `m = …` or `m: Map<String, Any> = …`. */
const MAP_INIT = /\s*(?::[^=\r\n]+)?=\s*/y
/** After a local map's name: `["key"] = `, on masked text. */
const MAP_INDEX = /\s*\[\s*"(_*)"\s*\]\s*=\s*/y
/** After a local map's name: `.put(`. */
const MAP_PUT = /\.put\s*\(/y

const NAME = /[\p{L}_$][\p{L}\p{N}\p{M}_$]*/gu
const NAME_PART = /[\p{L}\p{N}\p{M}_$]/u

/** Where each name in the body starts, found in one pass. */
function namesOf(body: Body): Map<string, number[]> {
  if (body.names) return body.names
  const names = new Map<string, number[]>()
  for (const m of body.masked.matchAll(NAME)) {
    // A name right after a digit, like the `L` of `1L`, is part of a number.
    if (m.index > 0 && NAME_PART.test(body.masked[m.index - 1])) continue
    const list = names.get(m[0])
    if (list) list.push(m.index)
    else names.set(m[0], [m.index])
  }
  body.names = names
  return names
}

/** The contents of the string literal that makes up `arg`, if it is one. */
const stringAt = (code: string, arg: Arg): string | undefined =>
  /^"([^"]*)"$/.exec(code.slice(arg.start, arg.end))?.[1]

/** The piece without the whitespace and comments around it, on masked text. */
function trimArg(masked: string, arg: Arg): Arg {
  let { start, end } = arg
  while (start < end && /\s/.test(masked[start])) start++
  while (end > start && /\s/.test(masked[end - 1])) end--
  return { start, end }
}

/**
 * The arguments between `from` and `to` in a masked body, split at the commas outside brackets
 * (or at `separator`, such as the `+` between operands) and trimmed of whitespace and comments. Commas in strings and comments are masked away; those
 * in type arguments such as `new HashMap<String, Object>()` don't split, while a `<` or `>`
 * used as an operator, as in `a < b` or `x -> x`, doesn't count as a bracket.
 */
export function splitArgs(masked: string, from: number, to: number, separator = ","): Arg[] {
  const out: Arg[] = []
  let depth = 0
  let start = from
  for (let i = from; i < to; i++) {
    const ch = masked[i]
    if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" || ch === "]" || ch === "}") depth--
    else if (ch === "<") i = typeArgumentsEnd(masked, i, to)
    else if (ch === separator && depth === 0) {
      const arg = trimArg(masked, { start, end: i })
      if (arg.start < arg.end) out.push(arg)
      start = i + 1
    }
  }
  const last = trimArg(masked, { start, end: to })
  if (last.start < last.end) out.push(last)
  return out
}

/** No type argument list in a call is this long; the cap keeps a run of `a<b` linear. */
const MAX_TYPE_ARGS = 256
const TYPE_ARGS_CHAR = /[\p{L}\p{N}\p{M}_$.,?*\s\[\]]/u

/**
 * The `>` closing type arguments opened by the `<` at `open`, or `open` itself when that `<` is
 * an operator: type arguments follow a name or `.` and hold only names, `,`, `?`, `*`, `[]` and
 * more of them.
 */
function typeArgumentsEnd(masked: string, open: number, to: number): number {
  if (open === 0 || !/[\p{L}\p{N}\p{M}_$.]/u.test(masked[open - 1])) return open
  let depth = 0
  const end = Math.min(to, open + MAX_TYPE_ARGS)
  for (let i = open; i < end; i++) {
    const ch = masked[i]
    if (ch === "<") depth++
    else if (ch === ">") {
      if (--depth === 0) return i
    } else if (!TYPE_ARGS_CHAR.test(ch)) return open
  }
  return open
}

function argumentNamesOf(cls: JavaClass): string[] {
  const m = cls.methods.find((x) => x.name === "getArgumentNames")
  const names: string[] = []
  const sources = [m?.body ?? "", ...cls.fields.map((f) => f.initializer ?? "")]
  // also constructor/initializer bodies: argumentNames.add("x") appears in methods named like the class (constructors are skipped) - scan all method bodies
  for (const method of cls.methods) sources.push(method.body)
  for (const src of sources) {
    for (const lit of src.matchAll(
      /(?:\.add|List\.of|listOf|mutableListOf|Arrays\.asList|singletonList|of)\s*\(\s*((?:"[^"]*"\s*,?\s*)+)\)/g,
    )) {
      for (const s of stringLiterals(lit[1])) if (!names.includes(s.value)) names.push(s.value)
    }
  }
  return names
}

/** Splits `a.b(c).name(args)` into base `a.b(c)`, name and args when the expression ends with a call. */
function splitCall(e: string): { base: string; name: string; args: string } | null {
  if (!e.endsWith(")")) return null
  let depth = 0
  let open = -1
  for (let k = e.length - 1; k >= 0; k--) {
    if (e[k] === ")") depth++
    else if (e[k] === "(") {
      depth--
      if (depth === 0) {
        open = k
        break
      }
    }
  }
  if (open <= 0) return null
  const prefix = e.slice(0, open).trimEnd()
  const m = /^([\s\S]+?)\.([\p{L}_$][\p{L}\p{N}\p{M}_$]*)$/u.exec(prefix)
  if (!m) return null
  return { base: m[1], name: m[2], args: e.slice(open + 1, -1) }
}

/** End of the statement/expression starting at `from`: the next `;`, newline or closing bracket at depth 0. */
function statementEnd(masked: string, from: number): number {
  let depth = 0
  for (let i = from; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === "(" || ch === "{" || ch === "[") depth++
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (depth === 0) return i
      depth--
    } else if ((ch === ";" || ch === "\n" || ch === "\r") && depth === 0) return i
  }
  return masked.length
}

function fileStem(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath
  return base.replace(/\.(java|kt)$/, "")
}

/** Index of the `]` matching the `[` (or `)` matching the `(`) at `open`, or -1. */
function closingBracket(masked: string, open: number): number {
  if (masked[open] === "(") return closingParen(masked, open)
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "[") depth++
    else if (masked[i] === "]" && --depth === 0) return i
  }
  return -1
}

function closingParen(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "(") depth++
    else if (masked[i] === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}
