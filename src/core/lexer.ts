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
const WHITESPACE = /^\s+/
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

/** What may come after a string literal: a close delimiter, an operator, punctuation or a keyword. */
const STRING_FOLLOWER = new RegExp(
  `\\s*(?:-?\\}\\}|-?%\\}|[)\\]},:?.\\[|]|(?:with|as|import|only|${WORD_OPERATORS.join("|")})(?![\\p{L}\\p{N}_])|${SYMBOL_OPERATOR_RE.source.slice(1)})`,
  "uy",
)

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
  /** True in a `{% %}` block whose tag isn't built in, where any word may follow a string. */
  private customTag = false
  private stringDepth = 0
  /**
   * What earlier scans found out about strings that would open at a position: they run to the
   * end of the text, or they close but get cut anyway. A later string opening there is cut
   * without scanning it again, which keeps lexing linear. See `lexString`.
   */
  private readonly reachesEnd = { '"': new Set<number>(), "'": new Set<number>() }
  private readonly cutAfterClose = { '"': new Set<number>(), "'": new Set<number>() }
  /**
   * Characters scanned for strings that were then cut and scanned again. Past the budget the
   * lexer stops cutting and follows Pebble's rules, so lexing stays linear whatever the input.
   */
  private wasted = 0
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
   * interpolation). Returns true when the close was found.
   */
  private lexExpressionTokens(state: State, out: Token[]): boolean {
    const closeRe = state === "print" ? /^(-)?\}\}/ : state === "execute" ? /^(-)?%\}/ : null
    // Pebble only recognises the closing delimiter outside brackets. We track curly braces
    // separately so that an unclosed `(` or `[` (a common typo) still lets `}}` end the block,
    // and `%}` always ends a statement, which keeps error recovery local to one block.
    let parenDepth = 0
    let curlyDepth = 0
    while (this.pos < this.text.length) {
      const rest = this.text.slice(this.pos)
      const ws = WHITESPACE.exec(rest)
      if (ws) {
        this.pos += ws[0].length
        continue
      }
      if (this.pos >= this.text.length) break
      const current = this.text.slice(this.pos)
      if (closeRe && (state === "execute" || curlyDepth === 0)) {
        const close = closeRe.exec(current)
        if (close) {
          const kind = state === "print" ? "printClose" : "executeClose"
          out.push({
            kind,
            value: close[0],
            start: this.pos,
            end: this.pos + close[0].length,
            trim: close[1] === "-",
          })
          this.pos += close[0].length
          return true
        }
      } else if (!closeRe && current[0] === "}" && curlyDepth === 0) {
        return true
      }
      const ch = current[0]
      let m = WORD_OPERATOR_RE.exec(current)
      if (m) {
        const value = m[0].replace(/\s+/g, " ")
        out.push({ kind: "operator", value, start: this.pos, end: this.pos + m[0].length })
        this.pos += m[0].length
        continue
      }
      m = SYMBOL_OPERATOR_RE.exec(current)
      if (m) {
        out.push({ kind: "operator", value: m[0], start: this.pos, end: this.pos + m[0].length })
        this.pos += m[0].length
        continue
      }
      m = NAME.exec(current)
      if (m) {
        out.push({ kind: "name", value: m[0], start: this.pos, end: this.pos + m[0].length })
        this.pos += m[0].length
        continue
      }
      m = LONG.exec(current) ?? NUMBER.exec(current)
      if (m) {
        out.push({ kind: "number", value: m[0], start: this.pos, end: this.pos + m[0].length })
        this.pos += m[0].length
        continue
      }
      if (PUNCTUATION.includes(ch)) {
        if (ch === "(" || ch === "[") parenDepth++
        else if (ch === "{") curlyDepth++
        else if (ch === ")" || ch === "]") {
          if (parenDepth === 0) this.error("E006", `Unexpected '${ch}'`, this.pos, this.pos + 1)
          else parenDepth--
        } else if (ch === "}") {
          if (curlyDepth === 0) this.error("E006", `Unexpected '${ch}'`, this.pos, this.pos + 1)
          else curlyDepth--
        }
        out.push({ kind: "punctuation", value: ch, start: this.pos, end: this.pos + 1 })
        this.pos += 1
        continue
      }
      if (ch === "'" || ch === '"') {
        out.push(this.lexString(ch))
        continue
      }
      // One code point, so a character outside the BMP is not split into its surrogate halves.
      const unknown = String.fromCodePoint(current.codePointAt(0) as number)
      const end = this.pos + unknown.length
      out.push({ kind: "unknown", value: unknown, start: this.pos, end })
      this.error("E006", `Unexpected character '${unknown}'`, this.pos, end)
      this.pos = end
    }
    return false
  }

  /**
   * Lexes a string literal. By Pebble's rules a string ends at the next unescaped quote, may span
   * lines, and may contain `}}` or `%}`, so a missing closing quote swallows every tag after it.
   * A string outside an interpolation that contains its block's close delimiter is therefore
   * lexed again and cut just before that delimiter when it never closes, or when the token after
   * its closing quote can't follow a string (like `x` in `{{ "a }}<b class="x">`). A valid
   * template is never cut.
   *
   * Each string is scanned at most twice, and the second scans have a budget (see `wasted`).
   * What a scan learns is remembered for the quotes it passed, so a later string opening at one
   * of them is cut without scanning it to the end again.
   */
  private lexString(quote: '"' | "'"): Token {
    const start = this.pos
    if (this.stringDepth > 0 || this.wasted > this.budget)
      return this.scanString(quote, false).token
    if (
      this.reachesEnd[quote].has(start) ||
      (!this.customTag && this.cutAfterClose[quote].has(start))
    ) {
      return this.scanString(quote, true).token
    }
    const diagnostics = this.diagnostics.length
    const scanned = this.scanString(quote, false)
    if (!scanned.sawClose) return scanned.token
    if (!scanned.token.unterminated) {
      if (this.canFollowString()) return scanned.token
      for (const q of scanned.escapedQuotes) this.cutAfterClose[quote].add(q)
    }
    this.wasted += this.pos - start
    this.pos = start
    this.diagnostics.length = diagnostics
    return this.scanString(quote, true).token
  }

  /**
   * Scans a string from its opening quote. With `cut`, a string outside an interpolation ends
   * before the first close delimiter of its block (and the delimiter's trim marker).
   */
  private scanString(
    quote: '"' | "'",
    cut: boolean,
  ): { token: Token; sawClose: boolean; escapedQuotes: number[] } {
    const start = this.pos
    this.pos += 1
    const parts: StringPart[] = []
    let textStart = this.pos
    let raw = ""
    let sawClose = false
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
        return { token: token(false), sawClose, escapedQuotes }
      }
      if (this.stringDepth === 0 && this.atBlockClose()) {
        if (cut) break
        sawClose = true
      }
      if (quote === '"' && ch === "#" && this.text[this.pos + 1] === "{") {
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
    return { token: token(true), sawClose, escapedQuotes }
  }

  /** True at the block's close delimiter, or at the trim marker in front of it. */
  private atBlockClose(): boolean {
    const at = this.text[this.pos] === "-" ? this.pos + 1 : this.pos
    return this.text.startsWith(this.blockClose, at)
  }

  /** True when the next token can follow a string literal in an expression or a tag. */
  private canFollowString(): boolean {
    if (this.customTag) return true
    STRING_FOLLOWER.lastIndex = this.pos
    return STRING_FOLLOWER.test(this.text)
  }
}

export function lex(text: string): LexResult {
  return new Lexer(text).run()
}
