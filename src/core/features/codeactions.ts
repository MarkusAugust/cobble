import type { Analysis } from "../analysis"
import type * as ast from "../ast"
import { walk } from "../ast"
import type { Diagnostic } from "../diagnostics-codes"
import { tagByName } from "../spec"

export type CodeAction =
  | {
      kind: "edit"
      title: string
      edits: { start: number; end: number; newText: string }[]
      diagnostic: Diagnostic
    }
  | { kind: "createFile"; title: string; templateName: string; diagnostic: Diagnostic }
  | {
      kind: "addCustom"
      title: string
      entryKind: "filter" | "function" | "test" | "tag"
      name: string
      diagnostic: Diagnostic
    }

/** The spaces and tabs before the offset when only they stand between it and a line start. */
const indentBefore = (text: string, offset: number): string | undefined => {
  let i = offset - 1
  while (i >= 0 && (text[i] === " " || text[i] === "\t")) i--
  return i < 0 || text[i] === "\n" || text[i] === "\r" ? text.slice(i + 1, offset) : undefined
}

/** Quick fixes for the given diagnostics (pure; the server converts offsets and executes). */
export function codeActions(analysis: Analysis, diagnostics: Diagnostic[]): CodeAction[] {
  const actions: CodeAction[] = []
  const { text } = analysis
  // Built on first use and shared by all the diagnostics, which may be every one in the file.
  let index: StatementIndex | undefined
  let eol: string | undefined
  for (const d of diagnostics) {
    switch (d.code) {
      case "E005": {
        index ??= indexStatements(analysis)
        const node = index.byOpenTag.get(`${d.start}:${d.end}`)
        const spec = node ? tagByName.get(node.tag) : undefined
        if (!node || !spec?.endTag) break
        const at = node.range.end
        const indent = indentBefore(text, node.openRange.start)
        const endTag = `{% ${spec.endTag} %}`
        // The file's own line break: \r\n, \n or \r, whichever comes first.
        eol ??= /\r\n?|\n/.exec(text)?.[0] ?? "\n"
        const atLineStart = at === 0 || text[at - 1] === "\n" || text[at - 1] === "\r"
        const newText =
          indent !== undefined ? `${atLineStart ? "" : eol}${indent}${endTag}${eol}` : endTag
        actions.push({
          kind: "edit",
          title: `Insert ${endTag}`,
          edits: [{ start: at, end: at, newText }],
          diagnostic: d,
        })
        break
      }
      case "E004": {
        index ??= indexStatements(analysis)
        const node = index.byEndName.get(d.start)
        if (node?.name && node.endName) {
          actions.push({
            kind: "edit",
            title: `Rename to 'endblock ${node.name.name}'`,
            edits: [{ ...node.endName.range, newText: node.name.name }],
            diagnostic: d,
          })
        }
        break
      }
      case "W006": {
        const m = /'([^']+)'/.exec(d.message)
        if (m)
          actions.push({
            kind: "createFile",
            title: `Create template '${m[1]}'`,
            templateName: m[1],
            diagnostic: d,
          })
        break
      }
      case "W001":
      case "W002":
      case "W003":
      case "E002": {
        const m = /'([^']+)'/.exec(d.message)
        if (!m) break
        const entryKind =
          d.code === "W001"
            ? "filter"
            : d.code === "W002"
              ? "test"
              : d.code === "W003"
                ? "function"
                : "tag"
        actions.push({
          kind: "addCustom",
          title: `Declare '${m[1]}' as a custom ${entryKind} in settings`,
          entryKind,
          name: m[1],
          diagnostic: d,
        })
        break
      }
      default:
        break
    }
  }
  return actions
}

interface StatementIndex {
  /** By the start and end of the open tag, `start:end`. */
  byOpenTag: Map<string, ast.Statement>
  /** Blocks by where the name after `endblock` starts. */
  byEndName: Map<number, ast.BlockStatement>
}

/** Statements by where their tags are, keeping the first in walk order when two share a place. */
function indexStatements(analysis: Analysis): StatementIndex {
  const index: StatementIndex = { byOpenTag: new Map(), byEndName: new Map() }
  walk(analysis.ast.body, (node) => {
    if (node.type === "Text" || node.type === "Comment" || node.type === "Print") return
    const key = `${node.openRange.start}:${node.openRange.end}`
    if (!index.byOpenTag.has(key)) index.byOpenTag.set(key, node)
    if (node.type === "Block" && node.endName && !index.byEndName.has(node.endName.range.start))
      index.byEndName.set(node.endName.range.start, node)
  })
  return index
}
