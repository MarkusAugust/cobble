/**
 * A tokenizer for Java source: names, numbers, string, text block and char literals, and
 * punctuation. Comments and whitespace are dropped. It never throws: an unterminated literal or
 * comment ends at the end of its line or of the text.
 */

export interface JavaToken {
  kind: "ident" | "number" | "string" | "char" | "punct"
  value: string
  start: number
  end: number
}

// Java identifiers: letters, currency symbols and connecting punctuation, then also digits and
// combining marks, as Character.isJavaIdentifierStart/Part allow.
const IDENT = /[\p{L}\p{Nl}\p{Sc}\p{Pc}][\p{L}\p{Nl}\p{Sc}\p{Pc}\p{N}\p{M}]*/uy
const NUMBER = /[0-9](?:[eEpP][+-]|[0-9a-zA-Z_]|\.[0-9])*/y
const SPACE = /\s+/y
const MULTI_PUNCT = ["...", "->", "::"]

export function tokenizeJava(text: string): JavaToken[] {
  const tokens: JavaToken[] = []
  const n = text.length
  let i = 0
  const match = (re: RegExp) => {
    re.lastIndex = i
    return re.exec(text)?.[0]
  }
  while (i < n) {
    const ch = text[i]
    const space = match(SPACE)
    if (space) {
      i += space.length
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      // A line comment ends at \n, \r\n or a lone \r.
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2)
      i = close === -1 ? n : close + 2
      continue
    }
    if (ch === '"' && text.startsWith('"""', i)) {
      let j = i + 3
      while (j < n && !text.startsWith('"""', j)) j += text[j] === "\\" ? 2 : 1
      const end = Math.min(n, j + 3)
      tokens.push({ kind: "string", value: text.slice(i, end), start: i, end })
      i = end
      continue
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < n && text[j] !== ch && text[j] !== "\n" && text[j] !== "\r")
        j += text[j] === "\\" ? 2 : 1
      const end = Math.min(n, text[j] === ch ? j + 1 : j)
      tokens.push({
        kind: ch === '"' ? "string" : "char",
        value: text.slice(i, end),
        start: i,
        end,
      })
      i = end
      continue
    }
    const ident = match(IDENT)
    if (ident) {
      tokens.push({ kind: "ident", value: ident, start: i, end: i + ident.length })
      i += ident.length
      continue
    }
    const number = match(NUMBER)
    if (number) {
      tokens.push({ kind: "number", value: number, start: i, end: i + number.length })
      i += number.length
      continue
    }
    const multi = MULTI_PUNCT.find((p) => text.startsWith(p, i))
    // One code point, so a character outside the BMP stays whole.
    const value = multi ?? String.fromCodePoint(text.codePointAt(i) as number)
    tokens.push({ kind: "punct", value, start: i, end: i + value.length })
    i += value.length
  }
  return tokens
}

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" }

/**
 * For each opening `(`, `[` or `{`, the index of its closing token; `tokens.length` when it is
 * never closed. Each kind is matched on its own, so a stray `)` can't unbalance the braces.
 */
export function matchBrackets(tokens: JavaToken[]): Int32Array {
  const match = new Int32Array(tokens.length).fill(-1)
  const stacks: Record<string, number[]> = { "(": [], "[": [], "{": [] }
  tokens.forEach((t, i) => {
    if (t.kind !== "punct") return
    if (t.value in OPENERS) stacks[t.value].push(i)
    else if (t.value === ")" || t.value === "]" || t.value === "}") {
      const open = t.value === ")" ? "(" : t.value === "]" ? "[" : "{"
      const at = stacks[open].pop()
      if (at !== undefined) match[at] = i
    }
  })
  for (const stack of Object.values(stacks)) for (const at of stack) match[at] = tokens.length
  return match
}
