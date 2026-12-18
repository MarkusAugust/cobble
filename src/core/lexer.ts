import type { Diagnostic } from "./diagnostics-codes"
import { tagByName } from "./spec/tags"

export type TokenKind =
  | "text"
  | "commentOpen"
  | "commentText"
  | "commentClose"
  | "printOpen"
  | "printClose"
  | "executeOpen"
  | "executeClose"
  | "name"
  | "number"
  | "string"
  | "punctuation"
  | "operator"
  | "verbatimText"
  | "unknown"
  | "eof"

export interface StringTextPart {
  kind: "text"
  value: string
  start: number
  end: number
}

export interface StringExprPart {
  kind: "expr"
  tokens: Token[]
  start: number
  end: number
}

export type StringPart = StringTextPart | StringExprPart

export interface Token {
  kind: TokenKind
  /** Raw text for most tokens; the unquoted content for strings. */
  value: string
  start: number
  end: number
  /** Whitespace-control `-` present on a delimiter. */
  trim?: boolean
  quote?: '"' | "'"
  /** Present for double-quoted strings containing `#{ }` interpolation. */
  parts?: StringPart[]
  unterminated?: boolean
}

export interface LexResult {
  tokens: Token[]
  diagnostics: Diagnostic[]
}

const START_DELIMITER = /\{\{|\{%|\{#/g
const VERBATIM_START = /^\{%(-)?\s*verbatim\s*(-)?%\}/
const VERBATIM_END = /\{%(-)?\s*endverbatim\s*(-)?%\}/g
const NAME = /^[\p{L}_][\p{L}\p{N}_]*/u
const LONG = /^[0-9]+L/
const NUMBER = /^[0-9]+(?:\.[0-9]+)?/
const WHITESPACE = /\s+/y
const PRINT_CLOSE = /^(-)?\}\}/
const EXECUTE_CLOSE = /^(-)?%\}/
const PUNCTUATION = "()[]{}?:.,|="
const WORD_OPERATORS = ["is not", "contains", "equals", "not", "and", "or", "is"]
const SYMBOL_OPERATORS = ["==", "!=", "<=", ">=", "..", "~", "+", "-", "*", "/", "%", "<", ">", "|"]
const WORD_OPERATOR_RE = new RegExp(
  `^(?:${WORD_OPERATORS.map((o) => o.replace(/ /g, "\\s+")).join("|")})(?![\\p{L}\\p{N}_])`,
  "u",
)
const SYMBOL_OPERATOR_RE = new RegExp(
  `^(?:${SYMBOL_OPERATORS.map((o) => o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
)

const UNARY_OPERATORS = new Set(["not", "+", "-"])
/** Words that may follow an operand in a built-in tag, as in `{% import "x" as y %}`. */
const TAG_WORDS = new Set(["with", "as", "import", "only"])
const WORD = /^[\p{L}_]/u
const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" }

type State = "print" | "execute" | "interpolation"

const NAME_AFTER_SPACE = /-?\s*([\p{L}_][\p{L}\p{N}_]*)/uy

/**
 * How deeply expressions, statements and string interpolations may nest. Deeper input gets an
 * E008 diagnostic instead of a stack overflow, here and in every feature that walks the AST.
 */
export const MAX_NESTING_DEPTH = 500
export const NESTING_MESSAGE = `Nested more than ${MAX_NESTING_DEPTH} levels deep`

class Lexer {
  private pos = 0
  /** The close delimiter of the block being lexed, which an unterminated string stops at. */
  private blockClose = "}}"
  /** True in a `{% %}` block whose tag isn't built in, where any token may follow a string. */
  private customTag = false
  private stringDepth = 0
  /**
   * What earlier scans found out about strings that would open at a position: they run to the
   * end of the text, or they close but get cut anyway in a block with the close delimiter
   * stored. A later string opening there is cut without scanning it again, which keeps lexing
   * linear. See `lexString`.
   */
  private readonly reachesEnd = { '"': new Set<number>(), "'": new Set<number>() }
  private readonly cutAfterClose = {
    '"': new Map<number, string>(),
    "'": new Map<number, string>(),
  }
  /**
   * Characters scanned for strings that were then cut and scanned again. Past the budget the
   * lexer stops cutting and follows Pebble's rules, so lexing stays linear whatever the input.
   */
  private wasted = 0
  /**
   * The end of the last tag whose rest was read as an expression after a string. The strings in
   * it were read by Pebble's rules then, so they are lexed that way without reading it again.
   */
  private acceptedUntil = 0
  /**
   * True while a string is scanned to be cut. Strings in its interpolations then end at the same
   * delimiters it does, and so do the interpolations, so none of them reads past the tag.
   */
  private cutting = false
  /**
   * Whether the first delimiter in the last string scanned was the open delimiter of a tag, as
   * in `"{{ x }}"`, rather than its own tag's close, as after the stray quote in
   * `{{ "abc }}</p><a href="/x">`. The rest of a tag after the first kind of string may end
   * before another tag, since the tag lacks its close delimiter anyway.
   */
  private openFirst = false
  /** Where the content of the tag being lexed starts, and how many diagnostics came before. */
  private tagStart = 0
  private tagDiagnostics = 0
  /** Where a string being cut ends at the latest: its first line break, see `cutString`. */
  private stopAt = -1
  /** Set when a string was cut at a line break, which ends its tag there too. */
  private cutAtLineBreak = false
  private readonly budget: number
  readonly tokens: Token[] = []
  readonly diagnostics: Diagnostic[] = []

  constructor(private readonly text: string) {
    this.budget = 2 * text.length + 10_000
  }

  run(): LexResult {
    while (this.pos < this.text.length) {
      if (!this.lexData()) break
    }
    this.push("eof", "", this.text.length, this.text.length)
    return { tokens: this.tokens, diagnostics: this.diagnostics }
  }

  private push(
    kind: TokenKind,
    value: string,
    start: number,
    end: number,
    extra: Partial<Token> = {},
  ): Token {
    const token: Token = { kind, value, start, end, ...extra }
    this.tokens.push(token)
    return token
  }

  private error(code: Diagnostic["code"], message: string, start: number, end: number) {
    this.diagnostics.push({ code, message, start, end, severity: "error" })
  }

  /** Lexes plain text up to and including the next delimiter block. Returns false at end of input. */
  private lexData(): boolean {
    START_DELIMITER.lastIndex = this.pos
    const match = START_DELIMITER.exec(this.text)
    if (!match) {
      this.push("text", this.text.slice(this.pos), this.pos, this.text.length)
      this.pos = this.text.length
      return false
    }
    if (match.index > this.pos) {
      this.push("text", this.text.slice(this.pos, match.index), this.pos, match.index)
    }
    this.pos = match.index
    switch (match[0]) {
      case "{#":
        this.lexComment()
        break
      case "{%":
        if (!this.lexVerbatim()) this.lexBlock("execute")
        break
      default:
        this.lexBlock("print")
    }
    return true
  }

  private lexComment() {
    const start = this.pos
    this.push("commentOpen", "{#", start, start + 2)
    const close = this.text.indexOf("#}", start + 2)
    if (close === -1) {
      if (this.text.length > start + 2) {
        this.push("commentText", this.text.slice(start + 2), start + 2, this.text.length)
      }
      this.error("E001", "Unclosed comment: expected '#}'", start, start + 2)
      this.pos = this.text.length
      return
    }
    if (close > start + 2)
      this.push("commentText", this.text.slice(start + 2, close), start + 2, close)
    this.push("commentClose", "#}", close, close + 2)
    this.pos = close + 2
  }

  private lexVerbatim(): boolean {
    const rest = this.text.slice(this.pos)
    const open = VERBATIM_START.exec(rest)
    if (!open) return false
    const start = this.pos
    this.pushDelimiterTag(start, open[0], "verbatim", open[1] === "-", open[2] === "-")
    this.pos = start + open[0].length
    VERBATIM_END.lastIndex = this.pos
    const close = VERBATIM_END.exec(this.text)
    if (!close) {
      if (this.pos < this.text.length) {
        this.push("verbatimText", this.text.slice(this.pos), this.pos, this.text.length)
      }
      this.error(
        "E001",
        "Unclosed verbatim: expected '{% endverbatim %}'",
        start,
        start + open[0].length,
      )
      this.pos = this.text.length
      return true
    }
    if (close.index > this.pos) {
      this.push("verbatimText", this.text.slice(this.pos, close.index), this.pos, close.index)
    }
    this.pushDelimiterTag(close.index, close[0], "endverbatim", close[1] === "-", close[2] === "-")
    this.pos = close.index + close[0].length
    return true
  }

  /** Emits `{%[-] name [-]%}` as three tokens with correct offsets. */
  private pushDelimiterTag(
    start: number,
    raw: string,
    name: string,
    trimStart: boolean,
    trimEnd: boolean,
  ) {
    const openLen = trimStart ? 3 : 2
    this.push("executeOpen", raw.slice(0, openLen), start, start + openLen, { trim: trimStart })
    const nameOffset = raw.indexOf(name)
    this.push("name", name, start + nameOffset, start + nameOffset + name.length)
    const closeLen = trimEnd ? 3 : 2
    this.push(
      "executeClose",
      raw.slice(raw.length - closeLen),
      start + raw.length - closeLen,
      start + raw.length,
      {
        trim: trimEnd,
      },
    )
  }

  private lexBlock(state: "print" | "execute") {
    const start = this.pos
    const openKind = state === "print" ? "printOpen" : "executeOpen"
    const trim = this.text[start + 2] === "-"
    const openLen = trim ? 3 : 2
    this.push(openKind, this.text.slice(start, start + openLen), start, start + openLen, { trim })
    this.pos = start + openLen
    this.tagStart = this.pos
    this.tagDiagnostics = this.diagnostics.length
    this.blockClose = state === "print" ? "}}" : "%}"
    if (state === "execute") {
      NAME_AFTER_SPACE.lastIndex = this.pos
      const tag = NAME_AFTER_SPACE.exec(this.text)?.[1]
      this.customTag = tag !== undefined && !tagByName.has(tag)
    } else this.customTag = false
    const closed = this.lexExpressionTokens(state, this.tokens)
    if (!closed) {
      this.error(
        "E001",
        state === "print"
          ? "Unclosed expression: expected '}}'"
          : "Unclosed statement: expected '%}'",
        start,
        start + openLen,
      )
    }
  }

  /**
   * Lexes expression tokens into `out` until the closing delimiter (or the closing `}` of an
   * interpolation). Returns true when the close was found, false at the end of the text or the
   * open delimiter of the next tag or comment.
   */
  private lexExpressionTokens(state: State, out: Token[]): boolean {
    const close = state === "print" ? "printClose" : state === "execute" ? "executeClose" : null
    // Pebble only recognises the closing delimiter outside brackets. We track curly braces
    // separately so that an unclosed `(` or `[` (a common typo) still lets `}}` end the block,
    // and `%}` always ends a statement, which keeps error recovery local to one block.
    let parenDepth = 0
    let curlyDepth = 0
    for (;;) {
      const tokenEnd = this.pos
      this.skipWhitespace()
      if (this.pos >= this.text.length) return false
      if (this.atOpen()) {
        if (close) this.endUnclosed(out, close, tokenEnd)
        return false
      }
      if (!close && this.cutting && (this.atBlockClose() || this.atStop())) return false
      if (!close && this.text[this.pos] === "}" && curlyDepth === 0) return true
      const token = this.readToken(state === "execute" || curlyDepth === 0 ? close : null)
      if (this.cutAtLineBreak) {
        this.cutAtLineBreak = false
        out.push(token)
        if (close) out.push({ kind: close, value: "", start: this.pos, end: this.pos })
        return false
      }
      const { kind, value: ch, start } = token
      if (kind === close) {
        out.push(token)
        return true
      }
      if (kind === "punctuation") {
        if (ch === "(" || ch === "[") parenDepth++
        else if (ch === "{") curlyDepth++
        else if (ch === ")" || ch === "]") {
          if (parenDepth === 0) this.error("E006", `Unexpected '${ch}'`, start, start + 1)
          else parenDepth--
        } else if (ch === "}") {
          if (curlyDepth === 0) this.error("E006", `Unexpected '${ch}'`, start, start + 1)
          else curlyDepth--
        }
      } else if (kind === "unknown") {
        this.error("E006", `Unexpected character '${ch}'`, start, token.end)
      }
      out.push(token)
    }
  }

  private skipWhitespace() {
    WHITESPACE.lastIndex = this.pos
    if (WHITESPACE.test(this.text)) this.pos = WHITESPACE.lastIndex
  }

  /**
   * Reads the token at `pos`, which is neither whitespace nor the end of the text. `close` is
   * the kind of close delimiter that may end the block here, if any.
   */
  private readToken(close: "printClose" | "executeClose" | null): Token {
    const start = this.pos
    const current = this.text.slice(start)
    const take = (kind: TokenKind, value: string, length = value.length): Token => {
      this.pos = start + length
      return { kind, value, start, end: this.pos }
    }
    if (close) {
      const m = (close === "printClose" ? PRINT_CLOSE : EXECUTE_CLOSE).exec(current)
      if (m) return { ...take(close, m[0]), trim: m[1] === "-" }
    }
    let m = WORD_OPERATOR_RE.exec(current)
    if (m) return take("operator", m[0].replace(/\s+/g, " "), m[0].length)
    m = SYMBOL_OPERATOR_RE.exec(current)
    if (m) return take("operator", m[0])
    m = NAME.exec(current)
    if (m) return take("name", m[0])
    m = LONG.exec(current) ?? NUMBER.exec(current)
    if (m) return take("number", m[0])
    const ch = current[0]
    if (PUNCTUATION.includes(ch)) return take("punctuation", ch)
    if (ch === "'" || ch === '"') return this.lexString(ch)
    // One code point, so a character outside the BMP is not split into its surrogate halves.
    return take("unknown", String.fromCodePoint(current.codePointAt(0) as number))
  }

  /**
   * Lexes a string literal. By Pebble's rules a string ends at the next unescaped quote, may span
   * lines, and may contain `}}` or `%}`, so a missing closing quote swallows every tag after it.
   * A string outside an interpolation that contains its block's close delimiter, or the open
   * delimiter of any tag or comment, is therefore lexed again and cut just before the first of
   * them when it never closes, or when what follows its closing quote isn't the rest of an
   * expression (see `continuesExpression`). A valid template is never cut.
   *
   * Each string is scanned at most twice, and the second scans have a budget (see `wasted`).
   * What a scan learns is remembered for the quotes it passed, so a later string opening at one
   * of them is cut without scanning it to the end again.
   */
  private lexString(quote: '"' | "'"): Token {
    const start = this.pos
    if (this.stringDepth > 0 || this.wasted > this.budget || start < this.acceptedUntil)
      return this.scanString(quote, false).token
    if (
      this.reachesEnd[quote].has(start) ||
      (!this.customTag && this.cutAfterClose[quote].get(start) === this.blockClose)
    ) {
      return this.cutString(quote)
    }
    const diagnostics = this.diagnostics.length
    const scanned = this.scanString(quote, false)
    if (!scanned.sawBoundary) return scanned.token
    if (!scanned.token.unterminated) {
      if (this.continuesExpression(start)) return scanned.token
      for (const q of scanned.escapedQuotes) this.cutAfterClose[quote].set(q, this.blockClose)
    }
    this.wasted += this.pos - start
    this.pos = start
    this.diagnostics.length = diagnostics
    return this.cutString(quote)
  }

  /**
   * Ends a tag left without its close delimiter, at the open delimiter of the next tag, which
   * keeps the rest of the file intact. When that is on a later line, the tag ends on its first
   * line: what it read on the lines after that is dropped, with its diagnostics, and a string
   * running onto them is cut at the line break. An empty close token marks where it ends, after
   * its last token and the spaces after it, so its errors stay on the line being typed.
   */
  private endUnclosed(out: Token[], close: "printClose" | "executeClose", tokenEnd: number) {
    const next = this.pos
    let end = tokenEnd
    let lineBreak = this.tagStart
    while (lineBreak < next && this.text[lineBreak] !== "\n" && this.text[lineBreak] !== "\r")
      lineBreak++
    if (lineBreak < next) {
      const dropFrom = (offset: number) => {
        let keep = this.tagDiagnostics
        for (let i = this.tagDiagnostics; i < this.diagnostics.length; i++)
          if (this.diagnostics[i].start < offset) this.diagnostics[keep++] = this.diagnostics[i]
        this.diagnostics.length = keep
      }
      while ((out.at(-1)?.end ?? 0) > lineBreak && (out.at(-1)?.start ?? 0) >= this.tagStart) {
        const last = out.pop() as Token
        if (last.kind !== "string" || last.start >= lineBreak) continue
        dropFrom(last.start)
        this.wasted += last.end - last.start
        this.pos = last.start
        this.cutting = true
        this.stopAt = lineBreak
        try {
          out.push(this.scanString(last.quote ?? '"', true).token)
        } finally {
          this.cutting = false
          this.stopAt = -1
        }
        break
      }
      dropFrom(lineBreak)
      end = Math.max(this.tagStart, out.at(-1)?.end ?? this.tagStart)
    }
    while (this.text[end] === " " || this.text[end] === "\t") end++
    this.pos = Math.min(end, next)
    out.push({ kind: close, value: "", start: this.pos, end: this.pos })
  }

  /**
   * Scans a string to be cut. One cut before another tag on a later line than its quote is
   * scanned again and ends at its first line break, and so does its tag, so that both stay on
   * the line being typed instead of taking in the HTML up to that tag.
   */
  private cutString(quote: '"' | "'"): Token {
    const start = this.pos
    const diagnostics = this.diagnostics.length
    this.cutting = true
    try {
      const token = this.scanString(quote, true).token
      const lineBreak = this.atOpen() ? this.text.slice(start, this.pos).search(/[\r\n]/) : -1
      if (lineBreak === -1) return token
      this.wasted += this.pos - start
      this.pos = start
      this.diagnostics.length = diagnostics
      this.stopAt = start + lineBreak
      this.cutAtLineBreak = true
      return this.scanString(quote, true).token
    } finally {
      this.cutting = false
      this.stopAt = -1
    }
  }

  /** At `#{#`: true unless a comment `{# … #}` closes on this line. */
  private interpolationFirst(): boolean {
    if (this.text[this.pos + 2] !== "#") return false
    const from = this.pos + 3
    const lineEnd = Math.min(this.nextOf("\n", from), this.nextOf("\r", from))
    return this.nextOf("#}", from) > lineEnd
  }

  /** Where `what` next occurs from `from`, remembered so that scans going forward stay linear. */
  private nextOf(what: string, from: number): number {
    const memo = this.next.get(what)
    if (memo && memo.from <= from && from <= memo.at) return memo.at
    let at = this.text.indexOf(what, from)
    if (at === -1) at = this.text.length
    this.next.set(what, { from, at })
    return at
  }

  private readonly next = new Map<string, { from: number; at: number }>()

  private atStop(): boolean {
    return this.stopAt !== -1 && this.pos >= this.stopAt
  }

  /**
   * Scans a string from its opening quote. With `cut`, a string outside an interpolation ends
   * before the first close delimiter of its block (and the delimiter's trim marker) or open
   * delimiter of a tag or comment.
   */
  private scanString(
    quote: '"' | "'",
    cut: boolean,
  ): {
    token: Token
    /** The string passed its block's close delimiter or the open delimiter of a tag. */
    sawBoundary: boolean
    escapedQuotes: number[]
  } {
    const start = this.pos
    this.pos += 1
    const parts: StringPart[] = []
    let textStart = this.pos
    let raw = ""
    /** Quotes this string skipped as escapes: a string opening at one ends where this one does. */
    const escapedQuotes: number[] = []
    const flushText = () => {
      if (this.pos > textStart) {
        parts.push({
          kind: "text",
          value: this.text.slice(textStart, this.pos),
          start: textStart,
          end: this.pos,
        })
      }
    }
    const token = (unterminated: boolean): Token => ({
      kind: "string",
      value: raw,
      start,
      end: this.pos,
      quote,
      ...(unterminated ? { unterminated } : {}),
      ...(parts.some((p) => p.kind === "expr") ? { parts } : {}),
    })
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]
      if (ch === "\\" && this.pos + 1 < this.text.length) {
        if (this.text[this.pos + 1] === quote) escapedQuotes.push(this.pos + 1)
        raw += this.text[this.pos + 1]
        this.pos += 2
        continue
      }
      if (ch === quote) {
        flushText()
        this.pos += 1
        return { token: token(false), sawBoundary: this.hasBoundary(start + 1), escapedQuotes }
      }
      if ((cut || this.cutting) && (this.atBlockClose() || this.atOpen() || this.atStop())) break
      // In `"#{{ x }}`, half typed before a tag, the tag comes first when the string is cut. So
      // does a comment in `"#{# c #}`, but in `"#{#fff` the interpolation is being typed.
      if (
        quote === '"' &&
        ch === "#" &&
        this.text[this.pos + 1] === "{" &&
        !((cut || this.cutting) && this.atOpen(this.pos + 1) && !this.interpolationFirst())
      ) {
        if (this.stringDepth < MAX_NESTING_DEPTH) {
          flushText()
          const exprStart = this.pos
          this.pos += 2
          const tokens: Token[] = []
          this.stringDepth++
          const closed = this.lexExpressionTokens("interpolation", tokens)
          this.stringDepth--
          if (closed) this.pos += 1
          else this.error("E001", "Unclosed interpolation: expected '}'", exprStart, exprStart + 2)
          parts.push({ kind: "expr", tokens, start: exprStart, end: this.pos })
          textStart = this.pos
          raw += this.text.slice(exprStart, this.pos)
          continue
        }
        // Too deep to follow: report it and read `#{` as plain text.
        this.error("E008", NESTING_MESSAGE, this.pos, this.pos + 2)
      }
      raw += ch
      this.pos += 1
    }
    if (!cut && this.pos === this.text.length) {
      this.reachesEnd[quote].add(start)
      for (const q of escapedQuotes) this.reachesEnd[quote].add(q)
    }
    flushText()
    this.error("E001", `Unterminated string: expected ${quote}`, start, start + 1)
    return { token: token(true), sawBoundary: this.hasBoundary(start + 1), escapedQuotes }
  }

  /**
   * True at `{{`, `{%` or `{#`. Outside a string no expression has one, except a map whose first
   * key is a map written without a space, like `{{"a": 1}: 2}`, so it starts the next tag. In a
   * run like `{{%` or `{{{`, the tag starts at the last delimiter, after a brace being typed.
   */
  private atOpen(at = this.pos): boolean {
    if (this.text[at] !== "{") return false
    const next = this.text[at + 1]
    if (next === "%" || next === "#") return true
    const after = this.text[at + 2]
    return next === "{" && after !== "{" && after !== "%" && after !== "#"
  }

  /**
   * True when the text from `from` to `pos` holds the block's close delimiter or the open
   * delimiter of a tag, also in an interpolation or a string in one. Only the top-level string
   * of a tag is asked, and it has read that text already, so this costs no more than it did.
   */
  private hasBoundary(from: number): boolean {
    if (this.stringDepth > 0) return false
    const close = this.blockClose
    for (let i = from; i < this.pos; i++) {
      if (this.text[i] === close[0] && this.text[i + 1] === close[1]) {
        this.openFirst = false
        return true
      }
      if (this.atOpen(i)) {
        this.openFirst = true
        return true
      }
    }
    return false
  }

  /** True at the block's close delimiter, or at the trim marker in front of it. */
  private atBlockClose(): boolean {
    const at = this.text[this.pos] === "-" ? this.pos + 1 : this.pos
    return this.text.startsWith(this.blockClose, at)
  }

  /**
   * True when the text after a string's closing quote reads as the rest of an expression up to
   * the block's close delimiter, like `, "b") | upper }}`, or as one being typed, like `| }}`.
   * HTML after a stray quote hardly ever does: in `{{ "a }}<a href="/x">…`, the string that
   * opens after `/x` either never closes or is followed by a word. In a custom tag any tokens
   * may follow, but in no tag may another tag start first. Strings in the rest follow Pebble's
   * rules. A rest that doesn't read as an expression counts against the budget. One
   * that does is read once more, by the lexer, and then never again (see `acceptedUntil`).
   */
  private continuesExpression(stringStart: number): boolean {
    const from = this.pos
    const diagnostics = this.diagnostics.length
    this.stringDepth++
    const continues = this.readsAsExpressionTail(stringStart)
    this.stringDepth--
    if (continues) this.acceptedUntil = this.pos
    else this.wasted += this.pos - from
    this.pos = from
    this.diagnostics.length = diagnostics
    return continues
  }

  /**
   * Reads tokens after an operand until the close delimiter. Brackets closed without being
   * opened here belong to the expression around the string, as in `f("a }}", b) }}`. The tag
   * may end anywhere, also inside a bracket opened here, as while typing `f(a, }}`, but another
   * tag may not start before it.
   */
  private readsAsExpressionTail(stringStart: number): boolean {
    // A tag without its close delimiter may end before another tag, on a later line than this
    // string, when the string is on one line and holds the open delimiter of a tag before any
    // close delimiter of its own tag: `{{ "{{" ~ name` being typed above `<p>{{ x }}</p>`. A
    // stray quote in HTML reads on to a quote further on, usually on the same line.
    const lineBreak = /[\r\n]/
    // Not in a custom tag, which takes any tokens: HTML after a `{%` typed before it reads as one.
    const mayEndBeforeTag =
      !this.customTag && this.openFirst && !lineBreak.test(this.text.slice(stringStart, this.pos))
    const close = this.blockClose === "}}" ? "printClose" : "executeClose"
    const brackets: string[] = []
    /** An operator after an operand, an operand after an operator, a name after `.`, `|` or `is`. */
    let expect: "operator" | "operand" | "name" = "operator"
    let previous: Token | undefined
    /** The last token was a name, which `(` may call or `=` may name an argument after. */
    let afterName = false
    /** A line break between two tokens of the rest, not one inside a string in it. */
    let onLaterLine = false
    for (;;) {
      const tokenEnd = this.pos
      this.skipWhitespace()
      if (lineBreak.test(this.text.slice(tokenEnd, this.pos))) onLaterLine = true
      if (this.pos >= this.text.length) return false
      const ch = this.text[this.pos]
      if ((ch === '"' || ch === "'") && this.reachesEnd[ch].has(this.pos)) return false
      if (this.atOpen()) return mayEndBeforeTag && onLaterLine
      const inMap = close === "printClose" && brackets.at(-1) === "{"
      const token = this.readToken(inMap ? null : close)
      const before = previous
      const name = afterName
      previous = token
      afterName = false
      const { kind, value } = token
      // The tag may end anywhere a half-typed expression could, as in `| }}` or `f(a, }}`.
      if (kind === close) return true
      // A custom tag may take any tokens, as long as its own delimiter comes before another tag.
      if (this.customTag) continue
      if (expect === "name") {
        // `x.contains(y)` calls a method whose name is a word operator; `list.0` is an index.
        if (kind === "name" || (kind === "operator" && WORD.test(value))) afterName = true
        else if (kind !== "number" || before?.value !== ".") return false
        expect = "operator"
      } else if (expect === "operand") {
        if (kind === "name" || kind === "number" || kind === "string") {
          afterName = kind === "name"
          expect = "operator"
        } else if (kind === "operator" && UNARY_OPERATORS.has(value)) continue
        else if (kind === "punctuation" && "([{".includes(value)) brackets.push(value)
        else if (
          kind === "punctuation" &&
          before?.kind === "punctuation" &&
          before.value === OPENER[value]
        ) {
          // An empty `()`, `[]` or `{}`.
          brackets.pop()
          expect = "operator"
        } else if (kind === "punctuation" && value === ":" && before?.value === "?") continue
        else return false
      } else if (kind === "operator") {
        if (value === "not") return false
        expect = value === "|" || value === "is" || value === "is not" ? "name" : "operand"
      } else if (kind === "punctuation") {
        if (value === ".") expect = "name"
        else if (value === "[" || (value === "(" && name)) {
          brackets.push(value)
          expect = "operand"
        } else if (value === ")" || value === "]" || value === "}") {
          if (brackets.length > 0 && brackets.pop() !== OPENER[value]) return false
        } else if (value === "," || value === ":" || value === "?") expect = "operand"
        else if (value === "=" && name) expect = "operand"
        else return false
      } else if (kind === "name" && close === "executeClose" && TAG_WORDS.has(value)) {
        expect = "operand"
      } else return false
    }
  }
}

export function lex(text: string): LexResult {
  return new Lexer(text).run()
}
