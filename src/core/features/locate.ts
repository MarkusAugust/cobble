import type * as ast from "../ast"
import { nodeExpressions, walk, walkExpr } from "../ast"

export interface Located {
  /** Innermost statement or print node containing the offset. */
  node?: ast.Node
  /** Enclosing statements, outermost first. */
  parents: ast.Statement[]
  /** Innermost expression containing the offset. */
  expr?: ast.Expr
  /** Chain of expressions from outermost to innermost. */
  exprChain: ast.Expr[]
}

const contains = (r: ast.Range, offset: number) => offset >= r.start && offset <= r.end

/** Finds the innermost node and expression at an offset. */
export function locate(template: ast.Template, offset: number): Located {
  const result: Located = { parents: [], exprChain: [] }
  // The parents of the last node found. `walk` changes its parents array as it goes, so this
  // keeps a copy, and updates only the part that changed since the last node found: copying it
  // whole at every node down a deep nesting would take quadratic time.
  const path: ast.Statement[] = []
  walk(template.body, (node, parents) => {
    if (!contains(node.range, offset)) return
    if (node.type === "Text" || node.type === "Comment") return
    result.node = node
    // A statement at the same depth on both means the same ancestors above it.
    let same = Math.min(path.length, parents.length)
    while (same > 0 && path[same - 1] !== parents[same - 1]) same--
    path.length = same
    for (let i = same; i < parents.length; i++) path.push(parents[i])
  })
  result.parents = path
  if (result.node) {
    for (const e of nodeExpressions(result.node)) {
      if (!contains(e.range, offset)) continue
      walkExpr(e, (x) => {
        if (contains(x.range, offset)) result.exprChain.push(x)
      })
    }
    result.expr = result.exprChain[result.exprChain.length - 1]
  }
  return result
}
