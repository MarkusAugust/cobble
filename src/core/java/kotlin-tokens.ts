import type { JavaToken } from "./tokens"

/**
 * A tokenizer for Kotlin source: names (including `backtick names`), numbers, strings, chars and
 * punctuation. Comments and whitespace are dropped, but each token records whether a line break
 * came before it, since a line break can end a Kotlin declaration.
 *
 * A string is one token, string templates included: `"a ${b["c"]} d"` is a single string even
 * though it holds quotes and braces. It never throws, and it takes time linear in the input:
 * - a line string ends at its line break when it isn't closed; a `${…}` in it may span lines,
 *   but one that never closes properly ends the string at its first line break;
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
   * How far the longest scan of a half-written template reached. A template in a line string
   * that starts before this ends at its line again, so a broken file stays linear: no stretch
   * of text is read past its line breaks more than once. Templates after it span lines again.
   */
  private strictUntil = -1

  private strict(reached: number) {
    this.strictUntil = Math.max(this.strictUntil, reached)
  }

  constructor(private readonly text: string) {}

  /**
   * The last result of `space`. Templates nested in a half-written one go back to the same
   * place one after the other, and each would otherwise read the same comment again.
   */
  private lastSpace = { start: -1, end: 0, nl: false }

  /** End of the whitespace and comments at `i`, and whether they hold a line break. */
  space(i: number): { end: number; nl: boolean } {
    if (i === this.lastSpace.start) return this.lastSpace
    const start = i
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
    this.lastSpace = { start, end: i, nl }
    return this.lastSpace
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
    // The first line break inside a template that spanned lines. A line string can't hold a
    // break of its own, so it must close on the line where such a template closes; if it
    // doesn't, the template was half written and the string ends at that first break.
    let spanned = -1
    const unclosed = (end: number) => {
      if (spanned === -1) return end
      this.strict(end)
      return spanned
    }
    while (j < n) {
      const ch = text[j]
      if (ch === "\\") j += 2
      else if (ch === '"') return j + 1
      else if (isBreak(ch)) return unclosed(j)
      else if (ch === "$" && text[j + 1] === "{" && depth < MAX_TEMPLATE_DEPTH) {
        const t = this.template(j + 2, depth + 1, true)
        if (!t.closed) return t.end
        if (spanned === -1 && t.firstBreak !== -1) spanned = t.firstBreak
        j = t.end
      } else j++
    }
    return unclosed(Math.min(j, n))
  }

  /** End of a char literal starting at `i`; it ends at its line when it isn't closed. */
  char(i: number): number {
    const text = this.text
    let j = i + 1
    while (j < text.length && text[j] !== "'" && !isBreak(text[j])) j += text[j] === "\\" ? 2 : 1
    return Math.min(text.length, text[j] === "'" ? j + 1 : j)
  }

  /**
   * End of the code in a `${…}` that starts at `i`, just past its `}`. As in Kotlin, the code
   * may go on over several lines, also in a line string. In a line string a template that is
   * never closed, or whose `}` comes while a `(` or `[` in it is still open, is taken as half
   * written: the string then ends at the template's first line break.
   */
  template(
    i: number,
    depth: number,
    inLine: boolean,
  ): { end: number; closed: boolean; firstBreak: number } {
    const text = this.text
    const n = text.length
    let braces = 0
    let brackets = 0
    let firstBreak = -1
    while (i < n) {
      const space = this.space(i)
      if (inLine && space.nl) {
        // Cut before the whitespace or comment that holds the break, so that a break inside a
        // block comment doesn't leave the rest of the comment to be read as code.
        if (firstBreak === -1) firstBreak = i
        // Checked at every break, not once at the start: a template nested in this one may have
        // failed and read on already, and this one must not read that text a second time.
        if (i < this.strictUntil) return { end: firstBreak, closed: false, firstBreak }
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
          this.strict(i)
          return { end: firstBreak, closed: false, firstBreak }
        }
        i++
        if (braces-- === 0) return { end: i, closed: true, firstBreak }
      } else {
        if (ch === "(" || ch === "[") brackets++
        else if ((ch === ")" || ch === "]") && brackets > 0) brackets--
        i++
      }
    }
    if (inLine && firstBreak !== -1) {
      this.strict(n)
      return { end: firstBreak, closed: false, firstBreak }
    }
    return { end: n, closed: false, firstBreak }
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
