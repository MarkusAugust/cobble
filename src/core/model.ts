import type * as ast from "./ast"
import { childBodies, nodeExpressions, walk, walkExpr } from "./ast"

export interface TemplateRef {
  expr: ast.Expr
  /** The template name when it is a plain string literal. */
  literalName?: string
  range: ast.Range
  statement: ast.Statement
}

export interface BlockInfo {
  name: string
  nameRange: ast.Range
  node: ast.BlockStatement
}

export interface MacroInfo {
  name: string
  nameRange: ast.Range
  params: string[]
  node: ast.MacroStatement
}

export interface ImportInfo {
  ref: TemplateRef
  kind: "import" | "from"
  alias?: ast.Identifier
  names?: { name: ast.Identifier; alias?: ast.Identifier }[]
}

export interface TemplateModel {
  extends?: TemplateRef
  includes: TemplateRef[]
  imports: ImportInfo[]
  blocks: BlockInfo[]
  macros: MacroInfo[]
  sets: { name: string; nameRange: ast.Range; node: ast.SetStatement }[]
  /** Every template reference (extends, include, embed, import, from). */
  references: TemplateRef[]
}

function ref(expr: ast.Expr | null, statement: ast.Statement): TemplateRef | undefined {
  if (!expr) return undefined
  return {
    expr,
    literalName: expr.type === "String" && !expr.parts ? expr.value : undefined,
    range: expr.range,
    statement,
  }
}

/** Collects declarations and references from a parsed template. */
export function buildModel(template: ast.Template): TemplateModel {
  const model: TemplateModel = {
    includes: [],
    imports: [],
    blocks: [],
    macros: [],
    sets: [],
    references: [],
  }
  walk(template.body, (node) => {
    switch (node.type) {
      case "Extends": {
        const r = ref(node.template, node)
        if (r) {
          model.extends ??= r
          model.references.push(r)
        }
        break
      }
      case "Include":
      case "Embed": {
        const r = ref(node.template, node)
        if (r) {
          model.includes.push(r)
          model.references.push(r)
        }
        break
      }
      case "Import": {
        const r = ref(node.template, node)
        if (r) {
          model.imports.push({ ref: r, kind: "import", alias: node.alias })
          model.references.push(r)
        }
        break
      }
      case "From": {
        const r = ref(node.template, node)
        if (r) {
          model.imports.push({ ref: r, kind: "from", names: node.names })
          model.references.push(r)
        }
        break
      }
      case "Block":
        if (node.name) model.blocks.push({ name: node.name.name, nameRange: node.name.range, node })
        break
      case "Macro":
        if (node.name)
          model.macros.push({
            name: node.name.name,
            nameRange: node.name.range,
            params: node.params.map((p) => p.name.name),
            node,
          })
        break
      case "Set":
        if (node.name) model.sets.push({ name: node.name.name, nameRange: node.name.range, node })
        break
      default:
        break
    }
  })
  return model
}

export type VariableKind =
  | "set"
  | "loop"
  | "loop-variable"
  | "macro-parameter"
  | "context"
  | "import-alias"
  | "global"

export interface VariableInScope {
  name: string
  kind: VariableKind
  /** Where the variable is introduced. */
  range?: ast.Range
  detail?: string
}

export interface Scope {
  variables: VariableInScope[]
  /** Enclosing statements, outermost first. */
  enclosing: ast.Statement[]
  inFor: boolean
  inMacro: boolean
  inBlock: boolean
}

const contains = (r: ast.Range, offset: number) => offset >= r.start && offset <= r.end

/** The `import … as alias` names, visible in the whole template. */
function importAliases(model: TemplateModel): VariableInScope[] {
  return model.imports.flatMap((imp) =>
    imp.kind === "import" && imp.alias
      ? [
          {
            name: imp.alias.name,
            kind: "import-alias" as const,
            range: imp.alias.range,
            detail: `macros from ${imp.ref.literalName ?? "template"}`,
          },
        ]
      : [],
  )
}

/** Variables a for loop or a macro defines inside itself. */
function introducedBy(node: ast.Node): VariableInScope[] {
  if (node.type === "For" && node.variable)
    return [
      { name: node.variable.name, kind: "loop-variable", range: node.variable.range },
      {
        name: "loop",
        kind: "loop",
        range: node.tagRange,
        detail: "loop.index, loop.length, loop.first, loop.last, loop.revindex",
      },
    ]
  if (node.type === "Macro")
    return [
      ...node.params.map(
        (p): VariableInScope => ({
          name: p.name.name,
          kind: "macro-parameter",
          range: p.name.range,
        }),
      ),
      { name: "_context", kind: "context", range: node.tagRange, detail: "the caller's context" },
    ]
  return []
}

/** Variables and enclosing statements visible at an offset. */
export function scopeAt(template: ast.Template, model: TemplateModel, offset: number): Scope {
  const variables = new Map<string, VariableInScope>()
  const enclosing: ast.Statement[] = []
  // Inner definitions shadow outer ones, and a later `set` replaces an earlier one.
  const add = (v: VariableInScope) => variables.set(v.name, v)
  for (const v of importAliases(model)) add(v)

  function visitBody(body: ast.Node[]) {
    for (const node of body) {
      if (node.type === "Set" && node.name && node.range.end <= offset) {
        add({ name: node.name.name, kind: "set", range: node.name.range })
        continue
      }
      if (!contains(node.range, offset)) continue
      if (node.type === "Text" || node.type === "Comment" || node.type === "Print") return
      enclosing.push(node)
      // The loop variable is not defined in the `else` of a for loop.
      const inForElse =
        node.type === "For" && node.elseBody && node.elseRange && offset >= node.elseRange.start
      if (!inForElse) for (const v of introducedBy(node)) add(v)
      for (const child of childBodies(node)) {
        if (
          child.length > 0 &&
          offset >= child[0].range.start &&
          offset <= child[child.length - 1].range.end
        ) {
          visitBody(child)
          return
        }
      }
      // Offset is inside the node's header or between bodies: still inside the statement.
      return
    }
  }
  visitBody(template.body)
  return {
    variables: [...variables.values()],
    enclosing,
    inFor: enclosing.some((s) => s.type === "For"),
    inMacro: enclosing.some((s) => s.type === "Macro"),
    inBlock: enclosing.some((s) => s.type === "Block"),
  }
}

/**
 * The variable each variable expression refers to, as `scopeAt` at the start of the expression
 * finds it, for all of them in one walk. Calling `scopeAt` for each one walks the template again
 * every time, which made long templates take quadratic time.
 */
export function resolveVariables(
  template: ast.Template,
  model: TemplateModel,
): Map<ast.VariableExpr, VariableInScope> {
  const resolved = new Map<ast.VariableExpr, VariableInScope>()
  const visible = new Map<string, VariableInScope | undefined>()
  // What each `add` replaced, so leaving a body can put the outer variables back.
  const replaced: [string, VariableInScope | undefined][] = []
  const add = (v: VariableInScope) => {
    replaced.push([v.name, visible.get(v.name)])
    visible.set(v.name, v)
  }
  const restore = (mark: number) => {
    while (replaced.length > mark) {
      const [name, previous] = replaced.pop() as [string, VariableInScope | undefined]
      // Set to undefined rather than deleted: deleting and adding the same names over and over
      // makes a large map slow down in proportion to its size.
      visible.set(name, previous)
    }
  }
  const resolve = (node: ast.Node) => {
    for (const expr of nodeExpressions(node))
      walkExpr(expr, (e) => {
        if (e.type !== "Variable") return
        const v = visible.get(e.name)
        if (v) resolved.set(e, v)
      })
  }
  for (const v of importAliases(model)) add(v)

  function visitBody(body: ast.Node[]) {
    for (const node of body) {
      // A set is visible after its tag, not in its own value.
      if (node.type === "Set") {
        resolve(node)
        if (node.name) add({ name: node.name.name, kind: "set", range: node.name.range })
        continue
      }
      const mark = replaced.length
      for (const v of introducedBy(node)) add(v)
      resolve(node)
      const header = replaced.length
      for (const child of childBodies(node)) {
        // Sets in one body are not visible in the next, nor the loop variable in a for's `else`.
        restore(node.type === "For" && child === node.elseBody && node.elseRange ? mark : header)
        visitBody(child)
      }
      restore(mark)
    }
  }
  visitBody(template.body)
  return resolved
}
