import { type JavaToken, matchBrackets, tokenizeJava } from "./tokens"

/**
 * A deliberately small Java "parser": enough structure (types, members, annotations, method
 * bodies, string literals) to find Spring controllers, model attributes, getters and Pebble
 * extensions. It never throws on odd input; unknown constructs are skipped.
 */

export interface JavaType {
  /** Source text, e.g. `List<Item>`. */
  raw: string
  /** Simple name without package or generics, e.g. `List`. `Array` for `X[]`. */
  name: string
  args: JavaType[]
}

export interface JavaAnnotation {
  name: string
  /** The `value` attribute or first string literal argument, when present. */
  value?: string
  /** Offset in the file of `value`'s first character, inside its quotes, when it has one. */
  valueOffset?: number
  raw: string
}

export interface JavaParam {
  name: string
  type: JavaType
  annotations: JavaAnnotation[]
  /** Offset of the name in the file, or of the parameter's start when it has no name. */
  nameOffset: number
}

export interface JavaMethod {
  name: string
  returnType: JavaType
  params: JavaParam[]
  annotations: JavaAnnotation[]
  modifiers: string[]
  /**
   * Body text between the braces (empty for abstract methods). A Kotlin expression body reads
   * as `return <expression>`.
   */
  body: string
  /**
   * Offset of the body in the file (position right after `{`), so that `bodyOffset + i` is the
   * file offset of `body[i]`; -1 without a body. For a Kotlin expression body this holds for
   * the expression, and `bodyOffset` lies before it by the length of `return `.
   */
  bodyOffset: number
  nameOffset: number
}

export interface JavaField {
  name: string
  type: JavaType
  annotations: JavaAnnotation[]
  modifiers: string[]
  nameOffset: number
  /** Initializer expression text, when present. */
  initializer?: string
}

export interface JavaClass {
  name: string
  /** `package.Outer.Inner` */
  fqn: string
  kind: "class" | "interface" | "record" | "enum"
  annotations: JavaAnnotation[]
  modifiers: string[]
  superclass?: JavaType
  interfaces: JavaType[]
  fields: JavaField[]
  methods: JavaMethod[]
  recordComponents: JavaParam[]
  nameOffset: number
  filePath: string
}

export interface JavaFile {
  filePath: string
  package: string
  imports: string[]
  classes: JavaClass[]
  /** Kotlin top-level functions (for example Ktor routing). */
  topLevelFunctions?: JavaMethod[]
}

/**
 * Replaces comments with spaces and string/char literal contents with underscores, keeping
 * offsets and line breaks. A string ends at its line when it isn't closed. With `kotlin`, a
 * string's `${…}` templates are read to their `}` like code, nested strings and lines included;
 * Java has no templates, so there `${` is plain text.
 */
export function maskJava(text: string, options: { kotlin?: boolean } = {}): string {
  return new Masker(text, !!options.kotlin).mask()
}

const MAX_MASK_TEMPLATE_DEPTH = 100
const isLineBreak = (ch: string | undefined) => ch === "\n" || ch === "\r"

class Masker {
  private readonly out: string[]
  /** Set once a template ran to the end of the text; later ones then end at their line. */
  private strictLines = false

  constructor(
    private readonly text: string,
    private readonly templates: boolean,
  ) {
    this.out = text.split("")
  }

  mask(): string {
    const text = this.text
    const n = text.length
    let i = 0
    while (i < n) {
      const ch = text[i]
      if (ch === "/" && text[i + 1] === "/") {
        while (i < n && !isLineBreak(text[i])) this.out[i++] = " "
      } else if (ch === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2)
        const end = close === -1 ? n : close + 2
        this.blank(i, end, " ")
        i = end
      } else if (ch === '"') {
        i = this.string(i, 0)
      } else if (ch === "'") {
        i = this.char(i)
      } else i++
    }
    return this.out.join("")
  }

  /** Masks [from, to) with `fill`, keeping line breaks. */
  private blank(from: number, to: number, fill: string) {
    for (let k = from; k < to; k++) if (!isLineBreak(this.text[k])) this.out[k] = fill
  }

  /** Masks the string starting at `i` and returns the index after it. */
  private string(i: number, depth: number): number {
    const text = this.text
    const n = text.length
    if (text.startsWith('"""', i)) {
      let j = i + 3
      while (j < n && !text.startsWith('"""', j)) {
        if (
          this.templates &&
          text[j] === "$" &&
          text[j + 1] === "{" &&
          depth < MAX_MASK_TEMPLATE_DEPTH
        ) {
          j = this.template(j + 2, depth + 1, false).end
        } else j++
      }
      const end = Math.min(n, j + 3)
      this.blank(i + 3, Math.min(n, j), "_")
      return end
    }
    let j = i + 1
    for (;;) {
      if (j >= n || isLineBreak(text[j])) break
      if (text[j] === "\\") j += 2
      else if (text[j] === '"') {
        this.blank(i + 1, j, "_")
        return j + 1
      } else if (
        this.templates &&
        text[j] === "$" &&
        text[j + 1] === "{" &&
        depth < MAX_MASK_TEMPLATE_DEPTH
      ) {
        const t = this.template(j + 2, depth + 1, true)
        if (!t.closed) {
          j = t.end
          break
        }
        j = t.end
      } else j++
    }
    // Not closed: the string ends at its line.
    const end = Math.min(j, n)
    this.blank(i + 1, end, "_")
    return end
  }

  private char(i: number): number {
    const text = this.text
    let j = i + 1
    while (j < text.length && text[j] !== "'" && !isLineBreak(text[j]))
      j += text[j] === "\\" ? 2 : 1
    const end = Math.min(text.length, text[j] === "'" ? j + 1 : j)
    this.blank(i + 1, text[j] === "'" ? j : end, "_")
    return end
  }

  /**
   * The code of a `${…}` starting at `i`, up to just past its `}`. In a line string, one that
   * never closes, or whose `}` comes while a `(` or `[` is open, is half written: it ends,
   * unclosed, at its first line break.
   */
  private template(i: number, depth: number, inLine: boolean): { end: number; closed: boolean } {
    const text = this.text
    const n = text.length
    let braces = 0
    let brackets = 0
    let firstBreak = -1
    while (i < n) {
      const ch = text[i]
      if (isLineBreak(ch)) {
        if (inLine && firstBreak === -1) firstBreak = i
        if (inLine && this.strictLines) return { end: i, closed: false }
        i++
      } else if (ch === '"') i = this.string(i, depth)
      else if (ch === "'") i = this.char(i)
      else if (ch === "{") {
        braces++
        i++
      } else if (ch === "}") {
        if (inLine && braces === 0 && brackets > 0 && firstBreak !== -1) {
          this.strictLines = true
          return { end: firstBreak, closed: false }
        }
        i++
        if (braces-- === 0) return { end: i, closed: true }
      } else {
        if (ch === "(" || ch === "[") brackets++
        else if ((ch === ")" || ch === "]") && brackets > 0) brackets--
        i++
      }
    }
    if (inLine && firstBreak !== -1) {
      this.strictLines = true
      return { end: firstBreak, closed: false }
    }
    return { end: n, closed: false }
  }
}

/** Index of the brace matching the `{` at `open`, or -1. Works on masked text. */
export function matchBrace(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "{") depth++
    else if (masked[i] === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Splits on commas that are not nested inside <>, (), [] or {}. */
export function splitTopLevel(text: string, separator = ","): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const ch of text) {
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ">" || ch === ")" || ch === "]" || ch === "}") depth--
    if (ch === separator && depth === 0) {
      parts.push(current)
      current = ""
    } else current += ch
  }
  if (current.trim()) parts.push(current)
  return parts.map((p) => p.trim()).filter((p) => p.length > 0)
}

export function parseType(raw: string): JavaType {
  let text = raw
    .trim()
    .replace(/\bfinal\s+/g, "")
    .replace(/@\w+(\([^)]*\))?\s*/g, "")
  let arrayDepth = 0
  while (text.endsWith("[]")) {
    text = text.slice(0, -2).trim()
    arrayDepth++
  }
  if (text.endsWith("...")) {
    text = text.slice(0, -3).trim()
    arrayDepth++
  }
  let name = text
  let args: JavaType[] = []
  const lt = text.indexOf("<")
  if (lt !== -1 && text.endsWith(">")) {
    name = text.slice(0, lt).trim()
    args = splitTopLevel(text.slice(lt + 1, -1)).map(parseType)
  }
  name = name.split(".").pop() ?? name
  let type: JavaType = { raw: text, name, args }
  for (let i = 0; i < arrayDepth; i++) type = { raw: `${type.raw}[]`, name: "Array", args: [type] }
  return type
}

const ANNOTATION = /@([A-Za-z_][\w.]*)(\s*\(([\s\S]*?)\))?/g

export function parseAnnotations(text: string, original = text): JavaAnnotation[] {
  const out: JavaAnnotation[] = []
  for (const m of text.matchAll(ANNOTATION)) {
    const name = (m[1].split(".").pop() ?? m[1]).trim()
    let value: string | undefined
    if (m[3] !== undefined) {
      const args = original.slice(m.index + m[0].indexOf("(") + 1, m.index + m[0].length - 1)
      const named = /\bvalue\s*=\s*"([^"]*)"/.exec(args)
      const first = /^\s*(?:\{\s*)?"([^"]*)"/.exec(args)
      value = named?.[1] ?? first?.[1]
    }
    out.push({ name, value, raw: original.slice(m.index, m.index + m[0].length) })
  }
  return out
}

/**
 * Whether the named argument `name` of `annotation` gives its value. Spring's `path` is an alias
 * for `value`, and so is `name` on `@ModelAttribute`; on a mapping, `name` names the mapping.
 */
export const isValueAlias = (annotation: string, name: string): boolean =>
  name === "value" || name === "path" || (name === "name" && annotation === "ModelAttribute")

const MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "final",
  "abstract",
  "default",
  "synchronized",
  "native",
  "transient",
  "volatile",
  "strictfp",
  "sealed",
  "non-sealed",
])

/** Like splitTopLevel, but also returns where each part starts in the input. */
export function splitTopLevelWithOffsets(
  text: string,
  separator = ",",
): { text: string; offset: number }[] {
  const parts: { text: string; offset: number }[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i]
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ">" || ch === ")" || ch === "]" || ch === "}") depth--
    if ((ch === separator && depth === 0) || i === text.length) {
      const raw = text.slice(start, i)
      const leading = raw.length - raw.trimStart().length
      const trimmed = raw.trim()
      if (trimmed) parts.push({ text: trimmed, offset: start + leading })
      start = i + 1
    }
  }
  return parts
}

/**
 * A Java text block's content as the compiler reads it: from after the line break that follows
 * its opening quotes, with the indentation its lines share removed, along with where the first
 * line's content starts in the token. Escapes are left as written.
 */
export function textBlock(value: string): { text: string; offset: number } {
  const closed = value.length >= 6 && value.endsWith('"""')
  const body = value.slice(3, closed ? -3 : undefined)
  const opening = /^[ \t\f]*(?:\r\n|\r|\n)/.exec(body)
  if (!opening) return { text: body, offset: 3 }
  const lines = body.slice(opening[0].length).split(/\r\n|\r|\n/)
  const leading = (line: string) => line.length - line.replace(/^[ \t\f]+/, "").length
  // The closing quotes' line counts even when it holds only whitespace.
  const significant = lines.filter((l, i) => l.trim() !== "" || (closed && i === lines.length - 1))
  const indent = Math.min(...significant.map(leading))
  const text = lines.map((l) => l.slice(Math.min(indent, leading(l))).replace(/[ \t\f]+$/, ""))
  return {
    text: text.join("\n"),
    offset: 3 + opening[0].length + Math.min(indent, leading(lines[0])),
  }
}

/** Parses one Java source file. */
export function parseJava(text: string, filePath: string): JavaFile {
  return new DeclarationParser(text, filePath).parseFile()
}

const TYPE_KEYWORDS = new Set(["class", "interface", "enum"])
const MAX_TYPE_DEPTH = 100
const MAX_CLASS_DEPTH = 200
const MAX_ANGLE_TOKENS = 256
const NOT_A_TYPE = new Set(["return", "throw", "new", "else", "case", "assert", "yield"])

/**
 * Reads the declarations of a Java file from its tokens: types with their annotations,
 * modifiers and supertypes, and their fields, methods and nested types. Method bodies and
 * initializers are skipped as balanced brackets. It never throws: anything it does not
 * understand is skipped up to the next `;` or block.
 */
class DeclarationParser {
  private readonly tokens: JavaToken[]
  private readonly match: Int32Array
  private i = 0
  /** Tokens at or after `limit` are treated as the end of the input. */
  private limit: number
  private readonly file: JavaFile
  /** Nesting of type arguments and of classes; past the limits they are skipped, not followed. */
  private typeDepth = 0
  private classDepth = 0

  constructor(
    private readonly text: string,
    private readonly filePath: string,
  ) {
    this.tokens = tokenizeJava(text)
    this.match = matchBrackets(this.tokens)
    this.limit = this.tokens.length
    this.file = { filePath, package: "", imports: [], classes: [] }
  }

  // ----- token helpers -----

  private peek(offset = 0): JavaToken | undefined {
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
      else if (t.value === ";" || t.value === "{" || t.value === "}") break
    }
    return open + 1
  }

  /**
   * A dotted name like `java.util.List`; empty when there is no name here. Type annotations
   * between the parts, as in `java.util.@Nullable List`, are skipped.
   */
  private qualifiedName(): string {
    const parts: string[] = []
    while (this.isIdent()) {
      parts.push((this.peek() as JavaToken).value)
      this.i++
      if (!this.isPunct(".") || !(this.isIdent(undefined, 1) || this.isPunct("@", 1))) break
      this.i++
      this.skipAnnotations()
    }
    return parts.join(".")
  }

  private skipAnnotations() {
    while (this.isPunct("@") && !this.isIdent("interface", 1)) this.readAnnotation()
  }

  /** Skips to the end of the current member: past the next `;`, or past a block. */
  private skipMember() {
    while (this.i < this.limit) {
      const t = this.tokens[this.i]
      if (t.kind === "punct" && t.value === ";") {
        this.i++
        return
      }
      if (t.kind === "punct" && t.value === "{") {
        this.i = this.after(this.i)
        return
      }
      if (t.kind === "punct" && t.value === "}") return
      this.i =
        t.kind === "punct" && (t.value === "(" || t.value === "[") ? this.after(this.i) : this.i + 1
    }
  }

  // ----- file -----

  parseFile(): JavaFile {
    if (this.isIdent("package")) {
      this.i++
      this.file.package = this.qualifiedName()
      this.skipMember()
    }
    while (this.isIdent("import")) {
      this.i++
      if (this.isIdent("static")) this.i++
      let name = this.qualifiedName()
      if (this.isPunct(".") && this.isPunct("*", 1)) {
        name += ".*"
        this.i += 2
      }
      this.file.imports.push(name)
      this.skipMember()
    }
    while (this.i < this.limit) {
      const start = this.i
      const head = this.readHead()
      const kind = this.typeKeyword()
      if (kind) this.parseTypeDeclaration(kind, head, this.file.package)
      else if (this.i === start) this.i++
    }
    return this.file
  }

  // ----- annotations and modifiers -----

  private readHead(): Head {
    const annotations: JavaAnnotation[] = []
    const modifiers: string[] = []
    for (;;) {
      if (this.isPunct("@") && !this.isIdent("interface", 1)) {
        annotations.push(this.readAnnotation())
      } else if (this.isIdent("non") && this.isPunct("-", 1) && this.isIdent("sealed", 2)) {
        modifiers.push("non-sealed")
        this.i += 3
      } else if (this.isIdent() && MODIFIERS.has((this.peek() as JavaToken).value)) {
        // `default` starts a member only in an interface; in a switch it can't appear here.
        modifiers.push((this.peek() as JavaToken).value)
        this.i++
      } else return { annotations, modifiers }
    }
  }

  private readAnnotation(): JavaAnnotation {
    const at = this.peek() as JavaToken
    this.i++
    const qualified = this.qualifiedName()
    const name = qualified.split(".").pop() ?? qualified
    let end = this.tokens[this.i - 1].end
    let value: { text: string; offset: number } | undefined
    if (this.isPunct("(")) {
      const open = this.i
      const close = this.match[open]
      value = this.annotationValue(name, open + 1, Math.min(close, this.limit))
      this.i = this.after(open)
      end = this.tokens[Math.min(close, this.tokens.length - 1)].end
    }
    const raw = this.text.slice(at.start, end)
    return value ? { name, value: value.text, valueOffset: value.offset, raw } : { name, raw }
  }

  /** The first string argument, or the one given to `value =` or an alias (also inside `{…}`). */
  private annotationValue(
    annotation: string,
    from: number,
    to: number,
  ): { text: string; offset: number } | undefined {
    const stringAt = (k: number) => {
      let t = this.tokens[k]
      if (t?.kind === "punct" && t.value === "{") t = this.tokens[k + 1]
      if (t?.kind !== "string" || k >= to) return undefined
      if (t.value.startsWith('"""')) {
        const block = textBlock(t.value)
        return { text: block.text, offset: t.start + block.offset }
      }
      return { text: this.unquote(t), offset: t.start + 1 }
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
      if (
        t.kind === "ident" &&
        isValueAlias(annotation, t.value) &&
        next?.kind === "punct" &&
        next.value === "="
      ) {
        return stringAt(k + 2)
      }
    }
    return undefined
  }

  private unquote(t: JavaToken): string {
    const quotes = t.value.startsWith('"""') ? 3 : 1
    const closed = t.value.length >= 2 * quotes && t.value.endsWith(t.value.slice(0, quotes))
    return t.value.slice(quotes, closed ? -quotes : undefined)
  }

  // ----- types -----

  /** The kind of type declaration starting here, consuming its keyword. */
  private typeKeyword(): JavaClass["kind"] | undefined {
    if (this.isPunct("@") && this.isIdent("interface", 1)) {
      this.i += 2
      return "interface"
    }
    const t = this.peek()
    if (t?.kind !== "ident") return undefined
    if (TYPE_KEYWORDS.has(t.value)) {
      this.i++
      return t.value as JavaClass["kind"]
    }
    // `record` is contextual: `record Name(` or `record Name<`.
    if (
      t.value === "record" &&
      this.isIdent(undefined, 1) &&
      (this.isPunct("(", 2) || this.isPunct("<", 2))
    ) {
      this.i++
      return "record"
    }
    return undefined
  }

  /** Parses a type declaration after its keyword, with its body and nested types. */
  private parseTypeDeclaration(kind: JavaClass["kind"], head: Head, prefix: string) {
    const nameToken = this.peek()
    if (nameToken?.kind !== "ident") return
    this.i++
    const name = nameToken.value
    if (this.isPunct("<")) this.i = this.afterAngle(this.i)
    let recordComponents: JavaParam[] = []
    if (kind === "record" && this.isPunct("(")) {
      recordComponents = this.parseParams(this.i + 1, this.match[this.i])
      this.i = this.after(this.i)
    }
    let extendsList: JavaType[] = []
    let implementsList: JavaType[] = []
    while (this.i < this.limit && !this.isPunct("{") && !this.isPunct(";")) {
      if (this.isIdent("extends")) {
        this.i++
        extendsList = this.typeList()
      } else if (this.isIdent("implements")) {
        this.i++
        implementsList = this.typeList()
      } else this.i++
    }
    const cls: JavaClass = {
      name,
      fqn: prefix ? `${prefix}.${name}` : name,
      kind,
      annotations: head.annotations,
      modifiers: head.modifiers,
      superclass: kind === "interface" ? undefined : extendsList[0],
      interfaces: kind === "interface" ? extendsList : implementsList,
      fields: [],
      methods: [],
      recordComponents,
      nameOffset: nameToken.start,
      filePath: this.filePath,
    }
    this.file.classes.push(cls)
    if (!this.isPunct("{")) return
    const open = this.i
    const close = this.match[open]
    const limit = this.limit
    this.limit = Math.min(close, limit)
    this.i = open + 1
    this.parseBody(cls)
    this.limit = limit
    this.i = this.after(open)
  }

  private typeList(): JavaType[] {
    const list: JavaType[] = []
    for (;;) {
      const type = this.readType()
      if (type) list.push(type)
      if (!this.isPunct(",")) return list
      this.i++
    }
  }

  /** A type such as `final @Nonnull Map<String, List<? extends Item>>[]`, or null. */
  private readType(): JavaType | null {
    if (this.typeDepth >= MAX_TYPE_DEPTH) return this.skipDeepType()
    this.typeDepth++
    try {
      return this.readTypeInner()
    } finally {
      this.typeDepth--
    }
  }

  /**
   * A type past the nesting limit: its name, with its own type arguments skipped flat instead
   * of read one level each, so the declaration around it still parses.
   */
  private skipDeepType(): JavaType | null {
    this.skipAnnotations()
    if (this.isPunct("?")) {
      this.i++
      if (this.isIdent("extends") || this.isIdent("super")) this.i++
    }
    const qualified = this.qualifiedName()
    if (!qualified) return null
    if (this.isPunct("<")) {
      let depth = 0
      while (this.i < this.limit) {
        const t = this.tokens[this.i]
        if (t.kind === "punct" && t.value === "@") {
          // A type annotation, possibly with arguments: `@Size(max = 2) String`.
          this.readAnnotation()
          continue
        }
        if (t.kind === "punct") {
          if (t.value === "<") depth++
          else if (t.value === ">") {
            this.i++
            if (--depth === 0) break
            continue
          } else if (";{}()=".includes(t.value)) break
        }
        this.i++
      }
    }
    let type: JavaType = { raw: qualified, name: qualified.split(".").pop() ?? qualified, args: [] }
    // Array dimensions, each possibly with a type annotation: `String @NonNull []`.
    for (;;) {
      const before = this.i
      this.skipAnnotations()
      if (this.isPunct("[") && this.isPunct("]", 1)) {
        this.i += 2
        type = arrayOf(type)
      } else {
        this.i = before
        return type
      }
    }
  }

  private readTypeInner(): JavaType | null {
    while (this.isPunct("@") || this.isIdent("final")) {
      if (this.isPunct("@")) this.readAnnotation()
      else this.i++
    }
    if (this.isPunct("?")) {
      this.i++
      if (this.isIdent("extends") || this.isIdent("super")) {
        const keyword = (this.peek() as JavaToken).value
        this.i++
        const bound = this.readType()
        if (bound) return { ...bound, raw: `? ${keyword} ${bound.raw}` }
      }
      return { raw: "?", name: "Object", args: [] }
    }
    const qualified = this.qualifiedName()
    if (!qualified) return null
    const args: JavaType[] = []
    let diamond = false
    if (this.isPunct("<")) {
      this.i++
      if (this.isPunct(">")) {
        diamond = true
        this.i++
      } else {
        for (;;) {
          const arg = this.readType()
          if (!arg) break
          args.push(arg)
          if (this.isPunct(",")) this.i++
          else break
        }
        if (this.isPunct(">")) this.i++
      }
    }
    const generics =
      args.length > 0 ? `<${args.map((a) => a.raw).join(", ")}>` : diamond ? "<>" : ""
    let type: JavaType = {
      raw: qualified + generics,
      name: qualified.split(".").pop() ?? qualified,
      args,
    }
    // Array dimensions, each possibly with a type annotation: `String @NonNull []`.
    for (;;) {
      const before = this.i
      this.skipAnnotations()
      if (this.isPunct("[") && this.isPunct("]", 1)) {
        this.i += 2
        type = arrayOf(type)
      } else {
        this.i = before
        return type
      }
    }
  }

  /** Parameters between the tokens `from` and `to`, split at top-level commas. */
  private parseParams(from: number, to: number): JavaParam[] {
    const params: JavaParam[] = []
    const saved = { i: this.i, limit: this.limit }
    let start = from
    let depth = 0
    for (let k = from; k <= to; k++) {
      const t = this.tokens[k]
      if (k < to && t.kind === "punct") {
        if (t.value === "(" || t.value === "[" || t.value === "{") k = this.match[k]
        else if (t.value === "<") depth++
        else if (t.value === ">") depth--
        if (!(t.value === "," && depth === 0)) continue
      } else if (k < to) continue
      if (k > start) params.push(this.parseParam(start, k))
      start = k + 1
    }
    this.i = saved.i
    this.limit = saved.limit
    return params
  }

  private parseParam(from: number, to: number): JavaParam {
    this.i = from
    this.limit = to
    const { annotations } = this.readHead()
    let type = this.readType()
    if (type) {
      // Varargs, possibly annotated: `String @NonNull ... names`.
      const before = this.i
      this.skipAnnotations()
      if (this.isPunct("...")) {
        this.i++
        type = arrayOf(type)
      } else this.i = before
    }
    const name = this.isIdent() ? (this.peek() as JavaToken).value : undefined
    if (!type || name === undefined) {
      const start = this.tokens[from].start
      const text = this.text.slice(start, this.tokens[to - 1].end)
      return { name: text, type: parseType("Object"), annotations, nameOffset: start }
    }
    const nameOffset = (this.peek() as JavaToken).start
    this.i++
    while (this.isPunct("[") && this.isPunct("]", 1)) {
      this.i += 2
      type = arrayOf(type)
    }
    return { name, type, annotations, nameOffset }
  }

  // ----- members -----

  private parseBody(cls: JavaClass) {
    if (cls.kind === "enum") this.skipEnumConstants()
    while (this.i < this.limit) {
      const start = this.i
      if (this.isPunct(";")) {
        this.i++
        continue
      }
      // instance or static initializer
      if (this.isPunct("{") || (this.isIdent("static") && this.isPunct("{", 1))) {
        this.i = this.after(this.isPunct("{") ? this.i : this.i + 1)
        continue
      }
      const head = this.readHead()
      const kind = this.typeKeyword()
      if (kind && this.classDepth >= MAX_CLASS_DEPTH) this.skipMember()
      else if (kind) {
        this.classDepth++
        this.parseTypeDeclaration(kind, head, cls.fqn)
        this.classDepth--
      }
      if (kind) continue
      if (this.isPunct("<")) this.i = this.afterAngle(this.i)
      if (this.isIdent(cls.name) && this.isPunct("(", 1)) {
        this.parseMethod(cls, head, null)
        continue
      }
      if (this.isIdent(cls.name) && this.isPunct("{", 1)) {
        // compact constructor of a record
        this.i = this.after(this.i + 1)
        continue
      }
      const typeStart = this.i
      const type = NOT_A_TYPE.has(this.peek()?.value ?? "") ? null : this.readType()
      if (type && this.isIdent() && this.isPunct("(", 1)) this.parseMethod(cls, head, type)
      else if (type && this.isIdent()) this.parseFields(cls, head, type)
      else {
        if (this.i === typeStart) this.skipMember()
        if (this.i === start) this.i++
      }
    }
  }

  /** Skips `A, B("x"), C { … };` at the start of an enum body. */
  private skipEnumConstants() {
    while (this.i < this.limit) {
      this.readHead()
      if (this.isIdent()) this.i++
      else if (this.isPunct(";")) {
        this.i++
        return
      } else return
      if (this.isPunct("(")) this.i = this.after(this.i)
      if (this.isPunct("{")) this.i = this.after(this.i)
      if (this.isPunct(",")) this.i++
      else if (this.isPunct(";")) {
        this.i++
        return
      } else return
    }
  }

  /** A method, or a constructor when `returnType` is null; the name token is next. */
  private parseMethod(cls: JavaClass, head: Head, returnType: JavaType | null) {
    const nameToken = this.peek() as JavaToken
    this.i++
    const open = this.i
    const params = this.parseParams(open + 1, Math.min(this.match[open], this.limit))
    this.i = this.after(open)
    let type = returnType ?? parseType("void")
    while (this.isPunct("[") && this.isPunct("]", 1)) {
      this.i += 2
      type = arrayOf(type)
    }
    let body = ""
    let bodyOffset = -1
    while (this.i < this.limit && !this.isPunct("{") && !this.isPunct(";") && !this.isPunct("}")) {
      this.i = this.isPunct("(") ? this.after(this.i) : this.i + 1
    }
    if (this.isPunct("{")) {
      const open = this.tokens[this.i]
      const close = this.match[this.i]
      bodyOffset = open.end
      body = this.text.slice(
        open.end,
        close < this.tokens.length ? this.tokens[close].start : this.text.length,
      )
      this.i = this.after(this.i)
    } else if (this.isPunct(";")) this.i++
    cls.methods.push({
      name: returnType ? nameToken.value : "<init>",
      returnType: type,
      params,
      annotations: head.annotations,
      modifiers: head.modifiers,
      body,
      bodyOffset,
      nameOffset: nameToken.start,
    })
  }

  /** `name [= init], name [= init];` after the type. */
  private parseFields(cls: JavaClass, head: Head, baseType: JavaType) {
    while (this.isIdent()) {
      const nameToken = this.peek() as JavaToken
      this.i++
      let type = baseType
      while (this.isPunct("[") && this.isPunct("]", 1)) {
        this.i += 2
        type = arrayOf(type)
      }
      let initializer: string | undefined
      if (this.isPunct("=")) {
        this.i++
        const from = this.i
        while (
          this.i < this.limit &&
          !this.isPunct(";") &&
          !this.isPunct("}") &&
          !this.startsDeclarator()
        ) {
          const t = this.tokens[this.i]
          if (t.kind === "ident" && t.value === "new") {
            // The created type may hold commas: `new HashMap<String, List<String>>()`.
            this.i++
            this.readType()
          } else if (t.kind === "ident" && t.value === "instanceof") {
            // A pattern's type may hold commas: `o instanceof Pair<A, B> p`.
            this.i++
            this.readType()
          } else if (
            t.kind === "punct" &&
            (t.value === "." || t.value === "::") &&
            this.isPunct("<", 1)
          ) {
            // Explicit type arguments of a call or method reference: `Map.<K, V>of()`,
            // `Arrays::<A, B>asList`.
            this.i = this.afterAngle(this.i + 1)
          } else if (
            t.kind === "ident" &&
            this.isPunct("<", 1) &&
            this.isReferenceType(this.i + 1)
          ) {
            // A generic type in a method reference: `HashMap<String, int[]>::new`.
            this.i = this.afterAngle(this.i + 1)
          } else {
            this.i =
              t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")
                ? this.after(this.i)
                : this.i + 1
          }
        }
        const last = Math.min(this.i, this.tokens.length) - 1
        if (last >= from)
          initializer = this.text.slice(this.tokens[from].start, this.tokens[last].end)
      }
      cls.fields.push({
        name: nameToken.value,
        type,
        annotations: head.annotations,
        modifiers: head.modifiers,
        nameOffset: nameToken.start,
        ...(initializer === undefined ? {} : { initializer }),
      })
      if (this.isPunct(",")) this.i++
      else break
    }
    if (this.isPunct(";")) this.i++
  }

  /** True when the `<` at `open` closes and the type is followed by `::`. */
  private isReferenceType(open: number): boolean {
    const after = this.afterAngle(open)
    const t = this.tokens[after]
    return after > open + 1 && t?.kind === "punct" && t.value === "::"
  }

  /** A top-level `,` that starts another declarator: `, name =`, `, name,`, `, name;`. */
  private startsDeclarator(): boolean {
    if (!this.isPunct(",") || !this.isIdent(undefined, 1)) return false
    const t = this.peek(2)
    return t === undefined || (t.kind === "punct" && ["=", ",", ";", "["].includes(t.value))
  }
}

interface Head {
  annotations: JavaAnnotation[]
  modifiers: string[]
}

const arrayOf = (type: JavaType): JavaType => ({
  raw: `${type.raw}[]`,
  name: "Array",
  args: [type],
})

/** String literals in a piece of source with their offsets (relative to the piece). */
export function stringLiterals(source: string): { value: string; start: number; end: number }[] {
  const out: { value: string; start: number; end: number }[] = []
  const re = /"((?:[^"\\\n\r]|\\.)*)"/g
  for (const m of source.matchAll(re))
    out.push({ value: m[1].replace(/\\"/g, '"'), start: m.index, end: m.index + m[0].length })
  return out
}
