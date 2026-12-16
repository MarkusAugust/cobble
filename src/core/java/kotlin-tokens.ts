import type { JavaToken } from "./tokens"

/**
 * A tokenizer for Kotlin source: names (including `backtick names`), numbers, strings, chars and
 * punctuation. Comments and whitespace are dropped, but each token records whether a line break
 * came before it, since a line break can end a Kotlin declaration.
 *
 * A string is one token, string templates included: `"a ${b["c"]} d"` is a single string even
 * though it holds quotes and braces. It never throws, and it takes time linear in the input:
 * - a line string ends at its line break when it isn't closed, and so does a `${…}` in it
 *   unless a bracket in the template is still open at the break;
 * - a raw string `"""…"""` or a block comment that isn't closed runs to the end of the text;
 * - templates nest at most MAX_TEMPLATE_DEPTH deep; deeper, `${` is plain text.
 */

export interface KotlinToken extends JavaToken {
  /** A line break (possibly inside a comment) comes between the previous token and this one. */
  nl: boolean
}

// Letters and `_`, then also digits, as Kotlin's grammar has it. Combining marks are let through
// too, so a name written with one keeps it instead of being cut where the mark is.
const IDENT = /[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{N}\p{M}_]*/uy
const NUMBER = /[0-9](?:[eEpP][+-]|[0-9a-zA-Z_]|\.[0-9])*/y
const MULTI_PUNCT = ["->", "::"]
export const MAX_TEMPLATE_DEPTH = 100

const isBreak = (ch: string | undefined) => ch === "\n" || ch === "\r"

class Scanner {
  /**
   * Set once a template in a line string ran to the end of the text with brackets open. From
   * then on such templates end at their line again, so a broken file stays linear.
   */
  private strictLines = false

  constructor(private readonly text: string) {}

  /** End of the whitespace and comments at `i`, and whether they hold a line break. */
  space(i: number): { end: number; nl: boolean } {
    const text = this.text
    const n = text.length
    let nl = false
    while (i < n) {
      const ch = text[i]
      if (ch === " " || ch === "\t" || ch === "\f" || ch === "﻿") i++
      else if (isBreak(ch)) {
        nl = true
        i++
      } else if (ch === "/" && text[i + 1] === "/") {
        while (i < n && !isBreak(text[i])) i++
      } else if (ch === "/" && text[i + 1] === "*") {
        // Kotlin block comments nest.
        let depth = 0
        while (i < n) {
          if (text[i] === "/" && text[i + 1] === "*") {
            depth++
            i += 2
          } else if (text[i] === "*" && text[i + 1] === "/") {
            i += 2
            if (--depth === 0) break
          } else {
            if (isBreak(text[i])) nl = true
            i++
          }
        }
      } else break
    }
    return { end: i, nl }
  }

  /** End of the string starting at `i` (a `"`). */
  string(i: number, depth: number): number {
    const text = this.text
    const n = text.length
    if (text.startsWith('"""', i)) {
      let j = i + 3
      while (j < n) {
        if (text.startsWith('"""', j)) {
          // Extra quotes before the closing three belong to the content.
          let end = j + 3
          while (text[end] === '"') end++
          return end
        }
        if (text[j] === "$" && text[j + 1] === "{" && depth < MAX_TEMPLATE_DEPTH) {
          j = this.template(j + 2, depth + 1, false).end
        } else j++
      }
      return n
    }
    let j = i + 1
    while (j < n) {
      const ch = text[j]
      if (ch === "\\") j += 2
      else if (ch === '"') return j + 1
      else if (isBreak(ch)) return j
      else if (ch === "$" && text[j + 1] === "{" && depth < MAX_TEMPLATE_DEPTH) {
        const t = this.template(j + 2, depth + 1, true)
        if (!t.closed) return t.end
        j = t.end
      } else j++
    }
    return Math.min(j, n)
  }

  /** End of a char literal starting at `i`; it ends at its line when it isn't closed. */
  char(i: number): number {
    const text = this.text
    let j = i + 1
    while (j < text.length && text[j] !== "'" && !isBreak(text[j])) j += text[j] === "\\" ? 2 : 1
    return Math.min(text.length, text[j] === "'" ? j + 1 : j)
  }

  /**
   * End of the code in a `${…}` that starts at `i`, just past its `}`. In a line string
   * (`inLine`) the code may go on over several lines while a bracket in it is open, as in
   * `"${format(\n  a,\n)}"`; a line break with all brackets closed ends it, unclosed. So does
   * the end of the text, and then the string ends at the template's first line break.
   */
  template(i: number, depth: number, inLine: boolean): { end: number; closed: boolean } {
    const text = this.text
    const n = text.length
    let braces = 0
    let brackets = 0
    let firstBreak = -1
    while (i < n) {
      const space = this.space(i)
      if (inLine && space.nl) {
        let k = i
        while (!isBreak(text[k])) k++
        if (firstBreak === -1) firstBreak = k
        if ((braces === 0 && brackets === 0) || this.strictLines) return { end: k, closed: false }
      }
      i = space.end
      if (i >= n) break
      const ch = text[i]
      if (ch === '"') i = this.string(i, depth)
      else if (ch === "'") i = this.char(i)
      else if (ch === "{") {
        braces++
        i++
      } else if (ch === "}") {
        if (braces === 0 && brackets > 0 && firstBreak !== -1) {
          // A `}` while a `(` or `[` is open, lines later: the template was never closed and
          // this `}` belongs to the code around the string, as while `"${f(` is being typed.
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

export function tokenizeKotlin(text: string): KotlinToken[] {
  const scanner = new Scanner(text)
  const tokens: KotlinToken[] = []
  const n = text.length
  let i = 0
  const push = (kind: KotlinToken["kind"], end: number, nl: boolean) => {
    tokens.push({ kind, value: text.slice(i, end), start: i, end, nl })
    i = end
  }
  for (;;) {
    const space = scanner.space(i)
    i = space.end
    if (i >= n) return tokens
    const nl = space.nl || tokens.length === 0
    const ch = text[i]
    if (ch === '"') {
      push("string", scanner.string(i, 0), nl)
      continue
    }
    if (ch === "'") {
      push("char", scanner.char(i), nl)
      continue
    }
    if (ch === "`") {
      let j = i + 1
      while (j < n && text[j] !== "`" && !isBreak(text[j])) j++
      push("ident", text[j] === "`" ? j + 1 : j, nl)
      continue
    }
    IDENT.lastIndex = i
    const ident = IDENT.exec(text)?.[0]
    if (ident) {
      push("ident", i + ident.length, nl)
      continue
    }
    NUMBER.lastIndex = i
    const number = NUMBER.exec(text)?.[0]
    if (number) {
      push("number", i + number.length, nl)
      continue
    }
    const multi = MULTI_PUNCT.find((p) => text.startsWith(p, i))
    // One code point, so a character outside the BMP stays whole.
    const value = multi ?? String.fromCodePoint(text.codePointAt(i) as number)
    push("punct", i + value.length, nl)
  }
}
