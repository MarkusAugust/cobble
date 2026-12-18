import type { Analysis } from "../analysis"
import { walk } from "../ast"
import { tagByName } from "../spec"

/**
 * When `offset` is right after the `%}` of an unclosed block tag, returns the end tag to insert
 * (for example `{% endif %}`), otherwise null.
 */
export function autoCloseTag(analysis: Analysis, offset: number): string | null {
  let result: string | null = null
  walk(analysis.ast.body, (node) => {
    if (result || node.type === "Text" || node.type === "Comment" || node.type === "Print") return
    if (node.openRange.end !== offset || node.closeRange) return
    const spec = tagByName.get(node.tag)
    if (!spec?.block || !spec.endTag) return
    const open = analysis.text.slice(node.openRange.start, node.openRange.end)
    const trimStart = open.startsWith("{%-") ? "-" : ""
    const trimEnd = open.endsWith("-%}") ? "-" : ""
    result = `{%${trimStart} ${spec.endTag} ${trimEnd}%}`
  })
  return result
}

/**
 * The word a linked block name may be, for the client's `wordPattern`. VS Code's language client
 * compiles it with `new RegExp(pattern)` and no flags, so `\p{L}` would mean a literal `p{L}` and
 * no real name would match. Letters outside ASCII are given as a range instead. VS Code stops
 * linking as soon as an edited name no longer matches as a whole.
 */
export const LINKED_NAME_PATTERN = "[A-Za-z_\\u00AA-\\uFFFF][\\w\\u00AA-\\uFFFF]*"

/** The same for names written as strings, `{% block "my-block" %}`: anything but a quote. */
export const LINKED_STRING_NAME_PATTERN = "[^\"'\\r\\n]*"

export interface LinkedEditing {
  ranges: { start: number; end: number }[]
  wordPattern: string
}

/**
 * The names of `{% block x %}` and `{% endblock x %}`, to be edited together, when `offset` is in
 * one of them. A name written as a string links only its inside, so the quotes stay, and may then
 * hold any text but a quote, as long as both names are strings.
 */
export function linkedEditing(analysis: Analysis, offset: number): LinkedEditing | null {
  let result: LinkedEditing | null = null
  walk(analysis.ast.body, (node) => {
    if (result || node.type !== "Block" || !node.name || !node.endName) return
    const inName = offset >= node.name.range.start && offset <= node.name.range.end
    const inEnd = offset >= node.endName.range.start && offset <= node.endName.range.end
    if (!inName && !inEnd) return
    const names = [node.name.range, node.endName.range].map((r) => inside(analysis.text, r))
    // A string left open is no name yet: linking it would mirror its quote into the other name.
    if (names.some((n) => n.open)) return
    result = {
      ranges: names.map((n) => n.range),
      wordPattern: names.every((n) => n.quoted) ? LINKED_STRING_NAME_PATTERN : LINKED_NAME_PATTERN,
    }
  })
  return result
}

/** Ranges that should be edited together: the names of `{% block x %}` and `{% endblock x %}`. */
export function linkedEditingRanges(
  analysis: Analysis,
  offset: number,
): { start: number; end: number }[] | null {
  return linkedEditing(analysis, offset)?.ranges ?? null
}

/** A name's range without its quotes, if it is a closed string, and whether it is a string left open. */
function inside(text: string, range: { start: number; end: number }) {
  const quote = text[range.start]
  const quoted =
    (quote === '"' || quote === "'") &&
    range.end - range.start >= 2 &&
    text[range.end - 1] === quote
  const open = (quote === '"' || quote === "'") && !quoted
  return { quoted, open, range: quoted ? { start: range.start + 1, end: range.end - 1 } : range }
}
