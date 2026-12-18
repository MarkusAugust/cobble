import { type KotlinToken, tokenizeKotlin } from "./kotlin-tokens"
import {
  isValueAlias,
  type JavaAnnotation,
  type JavaClass,
  type JavaField,
  type JavaFile,
  type JavaMethod,
  type JavaParam,
  type JavaType,
} from "./parser"
import { matchBrackets } from "./tokens"

/**
 * Kotlin support built on the same structures as the Java parser: classes (including data
 * classes, objects and companion objects) with properties and functions, plus top-level
 * functions (Ktor routes).
 *
 * It reads declarations from tokens and skips function bodies and initializers as wholes, so a
 * string template, a lambda or a comment in them can't be mistaken for a declaration. Kotlin
 * maps onto the Java shapes like this:
 * - `?` is dropped from types, `Array<T>` reads as `T[]`, a projection `out T` or `in T` as `T`,
 *   `*` as `Object`, and a function type as `Function`.
 * - A class's fields are the `val`/`var` parameters of its primary constructor, then the
 *   properties in its body; they are `private` when declared private or protected, otherwise
 *   `public`. A property without a type takes it from a simple initializer.
 * - A function without a return type returns `void` with a block body and `Object` with an
 *   expression body; `Unit` reads as `void`. An expression body reads as `return <expression>`.
 *   A `vararg` parameter is an array, and an extension function carries its receiver as a
 *   `Receiver` annotation.
 * - The superclass is the supertype called with a constructor, `Base()`; the others are
 *   interfaces. A companion object is the nested class `Companion` unless it has a name.
 */

const MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "override",
  "open",
  "abstract",
  "final",
  "suspend",
  "lateinit",
  "const",
  "inline",
  "infix",
  "operator",
  "data",
  "sealed",
  "enum",
  "annotation",
  "inner",
  "companion",
  "value",
  "external",
  "tailrec",
  "actual",
  "expect",
])
const PARAM_MODIFIERS = new Set(["vararg", "crossinline", "noinline", "val", "var"])
/** Words that start a declaration; after a line break they end the expression before them. */
const DECLARATION_START = new Set([
  ...MODIFIERS,
  "val",
  "var",
  "fun",
  "class",
  "interface",
  "object",
  "init",
  "constructor",
  "typealias",
  "get",
  "set",
])
/** Tokens that can't end an expression, so the line after them continues it. */
const CONTINUING = new Set([".", ",", "=", "->", "::", ":", "&", "|", "*", "/", "%"])
const RETURN_PREFIX = "return "
const MAX_TYPE_DEPTH = 100
const MAX_CLASS_DEPTH = 200
const MAX_ANGLE_TOKENS = 256

const OBJECT: JavaType = { raw: "Object", name: "Object", args: [] }
const simpleType = (name: string): JavaType => ({ raw: name, name, args: [] })
const arrayOf = (type: JavaType): JavaType => ({
  raw: `${type.raw}[]`,
  name: "Array",
  args: [type],
})

interface Head {
  annotations: JavaAnnotation[]
  modifiers: string[]
}

class KotlinParser {
  private readonly tokens: KotlinToken[]
  private readonly match: Int32Array
  private i = 0
  /** Tokens at or after `limit` are treated as the end of the input. */
  private limit: number
  private readonly file: JavaFile
  private typeDepth = 0
  private classDepth = 0

  constructor(
    private readonly text: string,
    private readonly filePath: string,
  ) {
    this.tokens = tokenizeKotlin(text)
    this.match = matchBrackets(this.tokens)
    this.limit = this.tokens.length
    this.file = { filePath, package: "", imports: [], classes: [], topLevelFunctions: [] }
  }

  // ----- token helpers -----

  private peek(offset = 0): KotlinToken | undefined {
    const at = this.i + offset
    return at < this.limit ? this.tokens[at] : undefined
  }

  private isPunct(value: string, offset = 0): boolean {
    const t = this.peek(offset)
    return t?.kind === "punct" && t.value === value
  }

  private isIdent(value?: string, offset = 0): boolean {
    const t = this.peek(offset)
    return t?.kind === "ident" && (value === undefined || t.value === value)
  }

  /** Index of the token after the bracket opened at `open`. */
  private after(open: number): number {
    return Math.min(this.match[open] + 1, this.tokens.length)
  }

  /** Index after the `>` closing the `<` at `open`, or `open + 1` when it isn't closed nearby. */
  private afterAngle(open: number): number {
    let depth = 0
    // No real type parameter list is this long; the cap keeps a run of unclosed ones linear.
    const end = Math.min(this.limit, open + MAX_ANGLE_TOKENS)
    for (let k = open; k < end; k++) {
      const t = this.tokens[k]
      if (t.kind !== "punct") continue
      if (t.value === "<") depth++
      else if (t.value === ">" && --depth === 0) return k + 1
      else if (t.value === "(" || t.value === "[") k = this.match[k]
      else if (t.value === ";" || t.value === "{" || t.value === "}" || t.value === "=") break
    }
    return open + 1
  }

  /** A dotted name like `java.util.List`; empty when there is no name here. */
  private qualifiedName(): string {
    const parts: string[] = []
    while (this.isIdent()) {
      parts.push((this.peek() as KotlinToken).value)
      this.i++
      if (!this.isPunct(".") || !this.isIdent(undefined, 1)) break
      this.i++
    }
    return parts.join(".")
  }

  /** Whether the token at `k` starts a declaration when it begins a line. */
  private startsDeclaration(k: number): boolean {
    const t = this.tokens[k]
    if (t.kind === "punct") return t.value === "@"
    if (t.kind !== "ident") return false
    // Context receivers: `context(Logger) fun log()`.
    if (t.value === "context") return this.tokens[k + 1]?.value === "("
    return DECLARATION_START.has(t.value)
  }

  /** Whether the line ending with the token at `k` goes on, as after `+`, `.` or `=`. */
  private continuesLine(k: number): boolean {
    const t = this.tokens[k]
    if (t?.kind !== "punct") return false
    if (t.value === "+" || t.value === "-") {
      // Not after a postfix `++` or `--`.
      const before = this.tokens[k - 1]
      return !(before?.value === t.value && before.end === t.start)
    }
    return CONTINUING.has(t.value)
  }

  /**
   * Skips an expression: to a `;`, a closing bracket of the enclosing code, or a line break
   * followed by a declaration. A top-level token for which `stop` is true ends it as well.
   * Brackets are skipped as wholes, so lambdas and calls can span lines.
   */
  private skipExpression(stop?: (k: number) => boolean) {
    const start = this.i
    while (this.i < this.limit) {
      const t = this.tokens[this.i]
      if (
        this.i > start &&
        t.nl &&
        !this.continuesLine(this.i - 1) &&
        this.startsDeclaration(this.i)
      )
        return
      if (t.kind === "punct") {
        if (t.value === ";" || t.value === ")" || t.value === "]" || t.value === "}") return
        if (stop?.(this.i)) return
        if (t.value === "(" || t.value === "[" || t.value === "{") {
          this.i = this.after(this.i)
          continue
        }
      }
      this.i++
    }
  }

  private skipDeclaration() {
    this.i++
    this.skipExpression()
  }

  // ----- file -----

  parseFile(): JavaFile {
    // File annotations: `@file:JvmName("X")`.
    while (this.isPunct("@") && this.isIdent("file", 1) && this.isPunct(":", 2)) {
      this.readAnnotations([])
    }
    if (this.isIdent("package")) {
      this.i++
      this.file.package = this.qualifiedName()
      if (this.isPunct(";")) this.i++
    }
    while (this.isIdent("import")) {
      this.i++
      let name = this.qualifiedName()
      if (this.isPunct(".") && this.isPunct("*", 1)) {
        name += ".*"
        this.i += 2
      }
      this.file.imports.push(name)
      if (this.isIdent("as")) this.i += 2
      if (this.isPunct(";")) this.i++
    }
    this.parseDeclarations(null, this.file.package)
    return this.file
  }

  // ----- annotations and modifiers -----

  private readHead(): Head {
    const annotations: JavaAnnotation[] = []
    const modifiers: string[] = []
    for (;;) {
      const next = this.peek(1)
      if (this.isPunct("@")) this.readAnnotations(annotations)
      else if (this.isIdent("context") && this.isPunct("(", 1)) this.i = this.after(this.i + 1)
      else if (this.isIdent("fun") && this.isIdent("interface", 1)) {
        modifiers.push("fun")
        this.i++
      } else if (
        this.isIdent() &&
        MODIFIERS.has((this.peek() as KotlinToken).value) &&
        (next?.kind === "ident" || (next?.kind === "punct" && next.value === "@"))
      ) {
        modifiers.push((this.peek() as KotlinToken).value)
        this.i++
      } else return { annotations, modifiers }
    }
  }

  /** Reads `@Name(…)`, `@target:Name`, or `@[A B(…)]` into `out`. */
  private readAnnotations(out: JavaAnnotation[]) {
    const at = this.peek() as KotlinToken
    this.i++
    // A use-site target: `@field:`, `@get:`, `@file:` …
    if (this.isIdent() && this.isPunct(":", 1) && !(this.peek(1) as KotlinToken).nl) this.i += 2
    if (this.isPunct("[")) {
      const open = this.i
      const close = Math.min(this.match[open], this.limit)
      const limit = this.limit
      this.limit = close
      this.i = open + 1
      while (this.i < this.limit) {
        if (this.isIdent()) out.push(this.readAnnotation(this.tokens[this.i]))
        else this.i++
      }
      this.limit = limit
      this.i = this.after(open)
      return
    }
    out.push(this.readAnnotation(at))
  }

  /** The annotation whose name starts here; its text starts at `from`. */
  private readAnnotation(from: KotlinToken): JavaAnnotation {
    const qualified = this.qualifiedName()
    const name = qualified.split(".").pop() ?? qualified
    let end = this.tokens[Math.max(0, this.i - 1)].end
    if (this.isPunct("<")) this.i = this.afterAngle(this.i)
    let value: { text: string; offset: number } | undefined
    if (this.isPunct("(") && !(this.peek() as KotlinToken).nl) {
      const open = this.i
      const close = this.match[open]
      value = this.annotationValue(name, open + 1, Math.min(close, this.limit))
      this.i = this.after(open)
      end = this.tokens[Math.min(close, this.tokens.length - 1)].end
    }
    const raw = this.text.slice(from.start, end)
    return value ? { name, value: value.text, valueOffset: value.offset, raw } : { name, raw }
  }

  /** The first string argument, or the one given to `value =` or an alias (also inside `[…]`). */
  private annotationValue(
    annotation: string,
    from: number,
    to: number,
  ): { text: string; offset: number } | undefined {
    const stringAt = (k: number) => {
      let t = this.tokens[k]
      if (t?.kind === "punct" && t.value === "[") t = this.tokens[++k]
      if (t?.kind !== "string" || k >= to) return undefined
      return { text: unquote(t.value), offset: t.start + (t.value.startsWith('"""') ? 3 : 1) }
    }
    const first = stringAt(from)
    if (first !== undefined) return first
    for (let k = from; k < to; k++) {
      const t = this.tokens[k]
      if (t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) {
        k = this.match[k]
        continue
      }
      const next = this.tokens[k + 1]
      const named = t.kind === "ident" && isValueAlias(annotation, t.value)
      if (named && next?.kind === "punct" && next.value === "=") return stringAt(k + 2)
    }
    return undefined
  }

  // ----- types -----

  /** A type such as `Map<String, List<out Item>>?` or `(Int) -> Unit`, or null. */
  readType(): JavaType | null {
    if (this.typeDepth >= MAX_TYPE_DEPTH) return null
    this.typeDepth++
    try {
      return this.readTypeInner()
    } finally {
      this.typeDepth--
    }
  }

  private readTypeInner(): JavaType | null {
    while (this.isPunct("@")) this.readAnnotations([])
    const first = this.i
    if (this.isIdent("suspend") && (this.isPunct("(", 1) || this.isIdent(undefined, 1))) this.i++
    let type: JavaType | null
    if (this.isPunct("(")) {
      const open = this.i
      this.i = this.after(open)
      if (this.isPunct("->")) return this.functionType(first)
      // A parenthesized type, as in `((Int) -> Unit)?`.
      const after = this.i
      this.i = open + 1
      type = this.readType()
      this.i = after
    } else {
      const qualified = this.qualifiedName()
      if (!qualified) return null
      const args = this.isPunct("<") ? this.typeArguments() : []
      const name = qualified.split(".").pop() ?? qualified
      type =
        name === "Array" && args.length === 1
          ? arrayOf(args[0])
          : {
              raw: args.length ? `${qualified}<${args.map((a) => a.raw).join(", ")}>` : qualified,
              name,
              args,
            }
    }
    while (this.isPunct("?")) this.i++
    // A function type with a receiver: `String.() -> Unit`.
    if (this.isPunct(".") && this.isPunct("(", 1)) {
      this.i = this.after(this.i + 1)
      if (this.isPunct("->")) return this.functionType(first)
    }
    return type
  }

  /** The rest of a function type after its parameter list; its text runs from `first`. */
  private functionType(first: number): JavaType {
    this.i++
    this.readType()
    const end = this.tokens[Math.max(first, this.i - 1)].end
    return { raw: this.text.slice(this.tokens[first].start, end), name: "Function", args: [] }
  }

  private typeArguments(): JavaType[] {
    const open = this.i
    this.i++
    const args: JavaType[] = []
    for (;;) {
      let arg: JavaType | null
      if (this.isPunct("*")) {
        this.i++
        arg = { raw: "*", name: "Object", args: [] }
      } else if (
        (this.isIdent("out") || this.isIdent("in")) &&
        !this.isPunct(",", 1) &&
        !this.isPunct(">", 1)
      ) {
        const variance = (this.peek() as KotlinToken).value
        this.i++
        const bound = this.readType()
        arg = bound && { ...bound, raw: `${variance} ${bound.raw}` }
      } else arg = this.readType()
      if (!arg) break
      args.push(arg)
      if (this.isPunct(",")) this.i++
      else break
    }
    if (this.isPunct(">")) this.i++
    else if (args.length === 0) this.i = this.afterAngle(open)
    return args
  }

  // ----- declarations -----

  /** Declarations up to `limit`: members of `cls`, or top-level ones when `cls` is null. */
  private parseDeclarations(cls: JavaClass | null, prefix: string) {
    if (cls?.kind === "enum") this.skipEnumEntries()
    while (this.i < this.limit) {
      const start = this.i
      if (this.isPunct(";")) {
        this.i++
        continue
      }
      const head = this.readHead()
      const t = this.peek()
      if (
        t?.kind === "ident" &&
        (t.value === "class" || t.value === "interface" || t.value === "object")
      ) {
        this.parseClass(head, prefix)
      } else if (t?.kind === "ident" && t.value === "fun") {
        const fn = this.parseFunction(head)
        if (fn) (cls ? cls.methods : (this.file.topLevelFunctions as JavaMethod[])).push(fn)
      } else if (t?.kind === "ident" && (t.value === "val" || t.value === "var")) {
        const field = this.parseProperty(head)
        if (field && cls) cls.fields.push(field)
      } else if (t?.kind === "ident" && (t.value === "init" || t.value === "typealias")) {
        this.skipDeclaration()
      } else if (t?.kind === "ident" && t.value === "constructor") {
        this.i++
        if (this.isPunct("(")) this.i = this.after(this.i)
        this.skipExpression()
      } else if (this.i === start) {
        // Something that isn't a declaration: skip it, brackets as wholes.
        this.i =
          t?.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")
            ? this.after(this.i)
            : this.i + 1
      }
    }
  }

  /** Skips enum entries up to the `;` that ends them; without one, they fill the body. */
  private skipEnumEntries() {
    while (this.i < this.limit) {
      const t = this.tokens[this.i]
      if (t.kind === "punct" && t.value === ";") {
        this.i++
        return
      }
      this.i =
        t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")
          ? this.after(this.i)
          : this.i + 1
    }
  }

  private parseClass(head: Head, prefix: string) {
    const keyword = (this.peek() as KotlinToken).value
    const keywordToken = this.peek() as KotlinToken
    this.i++
    let nameToken: KotlinToken | undefined
    if (this.isIdent() && !(this.peek() as KotlinToken).nl) {
      nameToken = this.peek() as KotlinToken
      this.i++
    } else if (keyword !== "object" || !head.modifiers.includes("companion")) {
      // An object expression or a broken declaration: nothing to record.
      this.skipExpression()
      return
    }
    const name = nameToken ? stripBackticks(nameToken.value) : "Companion"
    if (this.isPunct("<")) this.i = this.afterAngle(this.i)
    const fields: JavaField[] = []
    // The primary constructor: `(…)`, or `private constructor(…)`, `@Inject constructor(…)`.
    const beforeConstructor = this.i
    this.readHead()
    if (this.isIdent("constructor")) this.i++
    else if (!this.isPunct("(")) this.i = beforeConstructor
    if (this.isPunct("(")) {
      for (const p of this.parseParams(this.i)) if (p.field) fields.push(p.field)
      this.i = this.after(this.i)
    }
    const kind: JavaClass["kind"] =
      keyword === "interface" ? "interface" : head.modifiers.includes("enum") ? "enum" : "class"
    let superclass: JavaType | undefined
    const interfaces: JavaType[] = []
    if (this.isPunct(":")) {
      this.i++
      for (;;) {
        const type = this.readType()
        if (!type) break
        if (this.isPunct("(") && kind !== "interface" && !superclass) {
          superclass = type
          this.i = this.after(this.i)
        } else {
          if (this.isPunct("(")) this.i = this.after(this.i)
          interfaces.push(type)
        }
        if (this.isIdent("by")) {
          this.i++
          // The class body is not a trailing lambda of the delegate.
          this.skipExpression((k) => this.tokens[k].value === "," || this.tokens[k].value === "{")
        }
        if (!this.isPunct(",")) break
        this.i++
      }
    }
    if (this.isIdent("where")) {
      while (this.i < this.limit && !this.isPunct("{")) {
        if (this.i > 0 && (this.peek() as KotlinToken).nl && this.startsDeclaration(this.i)) break
        this.i++
      }
    }
    const cls: JavaClass = {
      name,
      fqn: prefix ? `${prefix}.${name}` : name,
      kind,
      annotations: head.annotations,
      modifiers: [...head.modifiers, "kotlin"],
      superclass,
      interfaces,
      fields,
      methods: [],
      recordComponents: [],
      nameOffset: (nameToken ?? keywordToken).start + (nameToken?.value.startsWith("`") ? 1 : 0),
      filePath: this.filePath,
    }
    if (!superclass) delete cls.superclass
    this.file.classes.push(cls)
    if (!this.isPunct("{")) return
    const open = this.i
    if (this.classDepth >= MAX_CLASS_DEPTH) {
      this.i = this.after(open)
      return
    }
    const limit = this.limit
    this.limit = Math.min(this.match[open], limit)
    this.i = open + 1
    this.classDepth++
    this.parseDeclarations(cls, cls.fqn)
    this.classDepth--
    this.limit = limit
    this.i = this.after(open)
  }

  /** Parameters in the brackets opened at `open`, with the field each `val`/`var` declares. */
  private parseParams(open: number): { param: JavaParam; field?: JavaField }[] {
    const out: { param: JavaParam; field?: JavaField }[] = []
    const saved = { i: this.i, limit: this.limit }
    this.limit = Math.min(this.match[open], saved.limit)
    this.i = open + 1
    while (this.i < this.limit) {
      const start = this.i
      const parsed = this.parseParam()
      if (parsed) out.push(parsed)
      // A default value, or whatever is left of a broken parameter.
      if (this.isPunct("=")) this.i++
      this.skipExpression((k) => this.tokens[k].value === "," && this.startsParam(k + 1))
      if (this.isPunct(",")) this.i++
      else if (this.i === start) this.i++
    }
    this.i = saved.i
    this.limit = saved.limit
    return out
  }

  /** Whether a parameter, or the end of the list, starts at `k`. */
  private startsParam(k: number): boolean {
    if (k >= this.limit) return true
    const t = this.tokens[k]
    const next = this.tokens[k + 1]
    if (t.kind === "punct") return t.value === "@"
    if (t.kind !== "ident") return false
    if (MODIFIERS.has(t.value) || PARAM_MODIFIERS.has(t.value)) return true
    return next?.kind === "punct" && next.value === ":"
  }

  private parseParam(): { param: JavaParam; field?: JavaField } | null {
    const annotations: JavaAnnotation[] = []
    const modifiers: string[] = []
    for (;;) {
      if (this.isPunct("@")) this.readAnnotations(annotations)
      else if (
        this.isIdent() &&
        (MODIFIERS.has((this.peek() as KotlinToken).value) ||
          PARAM_MODIFIERS.has((this.peek() as KotlinToken).value)) &&
        this.isIdent(undefined, 1)
      ) {
        modifiers.push((this.peek() as KotlinToken).value)
        this.i++
      } else break
    }
    const nameToken = this.peek()
    if (nameToken?.kind !== "ident" || !this.isPunct(":", 1)) return null
    this.i += 2
    let type = this.readType() ?? OBJECT
    if (modifiers.includes("vararg")) type = arrayOf(type)
    const name = stripBackticks(nameToken.value)
    const param: JavaParam = { name, type, annotations, nameOffset: nameStart(nameToken) }
    if (!modifiers.includes("val") && !modifiers.includes("var")) return { param }
    return {
      param,
      field: {
        name,
        type,
        annotations,
        modifiers: visibility(modifiers),
        nameOffset: nameStart(nameToken),
      },
    }
  }

  private parseFunction(head: Head): JavaMethod | null {
    this.i++
    // A bare `fun` still being typed: the declaration on the next line is not its name.
    if (this.peek()?.nl && this.startsDeclaration(this.i)) return null
    if (this.isPunct("<")) this.i = this.afterAngle(this.i)
    // The name, possibly after a receiver: `Application.configure`, `List<T>.second`.
    const start = this.i
    const receiverType = this.readType()
    let nameToken: KotlinToken | undefined
    let receiverEnd = -1
    if (receiverType && this.isPunct(".") && this.isIdent(undefined, 1)) {
      receiverEnd = this.i
      nameToken = this.peek(1)
      this.i += 2
    } else if (receiverType && this.i > start && this.tokens[this.i - 1].kind === "ident") {
      // A dotted name read as one type: the last part is the function's name.
      nameToken = this.tokens[this.i - 1]
      receiverEnd = this.i - 2 > start ? this.i - 2 : -1
    }
    if (!nameToken || !this.isPunct("(")) {
      this.skipExpression()
      return null
    }
    const params = this.parseParams(this.i).map((p) => p.param)
    this.i = this.after(this.i)
    let returnType: JavaType | null = null
    if (this.isPunct(":")) {
      this.i++
      returnType = this.readType()
    }
    if (this.isIdent("where")) {
      while (this.i < this.limit && !this.isPunct("{") && !this.isPunct("=")) {
        if ((this.peek() as KotlinToken).nl && this.startsDeclaration(this.i)) break
        this.i++
      }
    }
    let body = ""
    let bodyOffset = -1
    if (this.isPunct("{")) {
      const open = this.tokens[this.i]
      const close = this.match[this.i]
      const end = close < this.tokens.length ? this.tokens[close].start : this.text.length
      body = this.text.slice(open.end, end)
      bodyOffset = open.end
      this.i = this.after(this.i)
    } else if (this.isPunct("=")) {
      this.i++
      const first = this.i
      this.skipExpression()
      if (this.i > first) {
        const from = this.tokens[first].start
        body = RETURN_PREFIX + this.text.slice(from, this.tokens[this.i - 1].end)
        // Placed so that an index into the body is an offset into the file.
        bodyOffset = from - RETURN_PREFIX.length
      }
      if (!returnType) returnType = OBJECT
    }
    const receiver =
      receiverEnd === -1
        ? undefined
        : this.text.slice(this.tokens[start].start, this.tokens[receiverEnd - 1].end)
    return {
      name: stripBackticks(nameToken.value),
      returnType: !returnType || returnType.name === "Unit" ? simpleType("void") : returnType,
      params,
      annotations: receiver
        ? [...head.annotations, { name: "Receiver", value: receiver, raw: receiver }]
        : head.annotations,
      modifiers: head.modifiers,
      body,
      bodyOffset,
      nameOffset: nameStart(nameToken),
    }
  }

  private parseProperty(head: Head): JavaField | null {
    this.i++
    if (this.isPunct("<")) this.i = this.afterAngle(this.i)
    const nameToken = this.peek()
    // Destructuring and extension properties declare no field of the class.
    const extension =
      nameToken?.kind === "ident" &&
      (this.isPunct(".", 1) || this.isPunct("<", 1) || this.isPunct("?", 1))
    if (nameToken?.kind !== "ident" || extension) {
      this.skipExpression()
      this.skipAccessors()
      return null
    }
    this.i++
    let type: JavaType | null = null
    if (this.isPunct(":")) {
      this.i++
      // `val name:` with the type not written yet: the next line's declaration is not the type.
      const next = this.peek()
      if (!(next?.nl && this.startsDeclaration(this.i))) type = this.readType()
    }
    let initializer: string | undefined
    if (this.isIdent("by")) {
      this.i++
      this.skipExpression()
    } else if (this.isPunct("=")) {
      this.i++
      const first = this.i
      this.skipExpression()
      if (this.i > first)
        initializer = this.text.slice(this.tokens[first].start, this.tokens[this.i - 1].end)
    }
    this.skipAccessors()
    return {
      name: stripBackticks(nameToken.value),
      type: type ?? inferType(initializer),
      annotations: head.annotations,
      modifiers: visibility(head.modifiers),
      nameOffset: nameStart(nameToken),
      ...(initializer === undefined ? {} : { initializer }),
    }
  }

  /** Skips a property's `get()` and `set(value)`, with their modifiers and bodies. */
  private skipAccessors() {
    for (;;) {
      const before = this.i
      this.readHead()
      if (!this.isIdent("get") && !this.isIdent("set")) {
        this.i = before
        return
      }
      this.i++
      if (this.isPunct("(")) this.i = this.after(this.i)
      if (this.isPunct(":")) {
        this.i++
        this.readType()
      }
      if (this.isPunct("{")) this.i = this.after(this.i)
      else if (this.isPunct("=")) {
        this.i++
        this.skipExpression()
      }
    }
  }
}

const stripBackticks = (name: string) => name.replace(/^`|`$/g, "")
const nameStart = (t: KotlinToken) => t.start + (t.value.startsWith("`") ? 1 : 0)
const visibility = (modifiers: string[]) =>
  modifiers.includes("private") || modifiers.includes("protected") ? ["private"] : ["public"]

function unquote(literal: string): string {
  const quotes = literal.startsWith('"""') ? 3 : 1
  const closed = literal.length >= 2 * quotes && literal.endsWith(literal.slice(0, quotes))
  return literal.slice(quotes, closed ? -quotes : undefined)
}

/** The type of a property without one, from a simple initializer. */
function inferType(initializer: string | undefined): JavaType {
  const e = initializer ?? ""
  if (/^"/.test(e)) return simpleType("String")
  if (/^(true|false)$/.test(e)) return simpleType("Boolean")
  if (/^-?\d+L$/.test(e)) return simpleType("Long")
  if (/^-?\d+$/.test(e)) return simpleType("Int")
  if (/^-?\d*\.\d+$/.test(e)) return simpleType("Double")
  const ctor = /^([A-Z][\w.]*)\s*\(/.exec(e)
  if (ctor) return parseKotlinType(ctor[1])
  if (/^(listOf|mutableListOf|arrayListOf)\s*\(/.test(e))
    return { raw: "List<Object>", name: "List", args: [OBJECT] }
  if (/^(mapOf|mutableMapOf|hashMapOf)\s*\(/.test(e))
    return { raw: "Map<Object, Object>", name: "Map", args: [OBJECT, OBJECT] }
  return OBJECT
}

/** A Kotlin type written as text, such as `List<String?>`. */
export function parseKotlinType(raw: string): JavaType {
  return new KotlinParser(raw, "").readType() ?? OBJECT
}

/** Parses one Kotlin source file into the Java structures. */
export function parseKotlin(text: string, filePath: string): JavaFile {
  return new KotlinParser(text, filePath).parseFile()
}
