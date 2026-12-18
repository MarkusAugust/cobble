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

/** One variable, however many times it is set: what references and rename change together. */
export interface VariableBinding {
  /** Where it is introduced and every `set` of it, in the order they come. */
  sites: ast.Range[]
}

export interface VariableInScope {
  name: string
  kind: VariableKind
  /** Where the variable was last introduced or set before the place asked about. */
  range?: ast.Range
  detail?: string
  /** The same object for every `set` of one variable. */
  binding?: VariableBinding
}

export interface Scope {
  variables: VariableInScope[]
  /** Enclosing statements, outermost first. */
  enclosing: ast.Statement[]
  inFor: boolean
  inMacro: boolean
  inBlock: boolean
}

export interface Resolution {
  /** The variable each variable expression refers to, when it refers to one. */
  variables: Map<ast.VariableExpr, VariableInScope>
  /** Variable expressions inside a macro, which the template's variables do not reach. */
  inMacro: Set<ast.VariableExpr>
  /** The variable introduced or set at each name, by where the name starts. */
  bindings: Map<number, VariableBinding>
}

/**
 * One scope of Pebble's `ScopeChain`. Only the template, a for loop's body and a macro have one;
 * a macro's is local, so looking a name up stops there.
 */
interface Frame {
  vars: Map<string, VariableInScope | undefined>
  local: boolean
  /** Its place in the chain, the template's being 0. */
  depth: number
  /**
   * The variable each name has had in this scope, kept when a branch is undone: a name set in
   * two branches of an `if` is one variable, though neither branch sees the other's.
   */
  slots: Map<string, VariableBinding>
}

/** Whether `a` is set further on in the template than `b`. */
const later = (a?: VariableInScope, b?: VariableInScope) =>
  (a?.range?.start ?? -1) > (b?.range?.start ?? -1)

/** Thrown by a walk that has reached the offset it was asked about. */
class Reached {
  constructor(readonly scope: Scope) {}
}

/**
 * Walks the template in the order Pebble runs it and follows its scoping rules (see
 * `ScopeChain`, `ForNode`, `SetNode` and `MacroNode` in Pebble):
 *
 * - A for loop evaluates its iterable before it pushes the loop's scope, and runs its `else`
 *   in the scope around it.
 * - A macro runs in a local scope that stops lookups: the template's variables, `_context` and
 *   `import … as` aliases do not reach it. A parameter's default sees the parameters before it.
 * - `set` writes to the nearest scope that has the name. If none has it, it creates it in the
 *   macro's scope inside a macro, else in the innermost scope. So a `set` in an `if` or a
 *   `block` writes to the template, and one in a loop body to the loop unless the name exists.
 *
 * Only one branch of an `if`, and either a for loop's body or its `else`, runs, so each starts
 * from the variables before it, and after it any branch's variables may exist.
 *
 * With an `offset`, the walk stops there and throws what is visible at it.
 */
class ScopeWalk {
  readonly resolution: Resolution = {
    variables: new Map(),
    inMacro: new Set(),
    bindings: new Map(),
  }
  private readonly frames: Frame[] = []
  private readonly alive = new Set<Frame>()
  /**
   * The frames that have each name, outermost first, so a name is found without looking
   * through every scope around it: deep loops would otherwise take quadratic time.
   */
  private readonly holders = new Map<string, Frame[]>()
  /** Where the innermost macro's scope is, below which nothing is visible. */
  private readonly locals: number[] = [0]
  private readonly enclosing: ast.Statement[] = []
  private macros = 0
  /** Every change to a frame, with what it replaced, so branches can be undone. */
  private readonly log: [Frame, string, VariableInScope | undefined][] = []

  constructor(
    private readonly template: ast.Template,
    private readonly model: TemplateModel,
    private readonly offset?: number,
  ) {}

  run(): void {
    const root = this.push(false)
    this.put(root, { name: "_context", kind: "context", detail: "the template's context" })
    // Aliases imported outside loops and macros: visible in the whole template, as before.
    const nested = new Set<ast.Node>()
    walk(this.template.body, (node, parents) => {
      if (node.type === "Import" && parents.some((p) => p.type === "For" || p.type === "Macro"))
        nested.add(node)
    })
    for (const imp of this.model.imports)
      if (imp.kind === "import" && imp.alias && !nested.has(imp.ref.statement))
        this.introduce(root, this.aliasOf(imp))
    this.body(this.template.body, this.offset !== undefined)
  }

  private aliasOf(imp: ImportInfo): VariableInScope {
    const alias = imp.alias as ast.Identifier
    return {
      name: alias.name,
      kind: "import-alias",
      range: alias.range,
      detail: `macros from ${imp.ref.literalName ?? "template"}`,
    }
  }

  private push(local: boolean): Frame {
    const frame = { vars: new Map(), local, depth: this.frames.length, slots: new Map() }
    this.frames.push(frame)
    this.alive.add(frame)
    if (local) this.locals.push(frame.depth)
    return frame
  }

  private pop(): void {
    const frame = this.frames.pop() as Frame
    this.alive.delete(frame)
    if (frame.local) this.locals.pop()
    for (const [name, v] of frame.vars) if (v) this.unhold(name, frame)
  }

  private hold(name: string, frame: Frame): void {
    let frames = this.holders.get(name)
    if (!frames) {
      frames = []
      this.holders.set(name, frames)
    }
    let i = frames.length
    while (i > 0 && frames[i - 1].depth > frame.depth) i--
    frames.splice(i, 0, frame)
  }

  private unhold(name: string, frame: Frame): void {
    const frames = this.holders.get(name)
    if (!frames) return
    const i = frames.lastIndexOf(frame)
    if (i >= 0) frames.splice(i, 1)
  }

  /** The innermost frame that has the name and that lookups reach, if any. */
  private holder(name: string): Frame | undefined {
    const frames = this.holders.get(name)
    const frame = frames?.[frames.length - 1]
    return frame && frame.depth >= this.locals[this.locals.length - 1] ? frame : undefined
  }

  private put(frame: Frame, v: VariableInScope): void {
    const previous = frame.vars.get(v.name)
    this.log.push([frame, v.name, previous])
    frame.vars.set(v.name, v)
    if (!previous) this.hold(v.name, frame)
  }

  /** A new variable, with a binding of its own. */
  private introduce(frame: Frame, v: VariableInScope): void {
    const binding: VariableBinding = { sites: v.range && v.kind !== "loop" ? [v.range] : [] }
    if (v.range && v.kind !== "loop") this.resolution.bindings.set(v.range.start, binding)
    frame.slots.set(v.name, binding)
    this.put(frame, { ...v, binding })
  }

  private restore(mark: number): void {
    while (this.log.length > mark) {
      const [frame, name, previous] = this.log.pop() as [Frame, string, VariableInScope | undefined]
      // Set to undefined rather than deleted: deleting and adding the same names over and over
      // makes a large map slow down in proportion to its size.
      frame.vars.set(name, previous)
      if (!previous && this.alive.has(frame)) this.unhold(name, frame)
    }
  }

  private lookup(name: string): VariableInScope | undefined {
    return this.holder(name)?.vars.get(name)
  }

  /** `set name`: the scope that has the name, else the macro's, else the innermost. */
  private assign(name: ast.Identifier): void {
    const holder = this.holder(name.name)
    const innermostLocal = this.locals[this.locals.length - 1]
    const target =
      holder ??
      (innermostLocal > 0 ? this.frames[innermostLocal] : this.frames[this.frames.length - 1])
    const existing = holder?.vars.get(name.name)
    const binding = existing?.binding ?? target.slots.get(name.name) ?? { sites: [] }
    target.slots.set(name.name, binding)
    binding.sites.push(name.range)
    this.resolution.bindings.set(name.range.start, binding)
    this.put(target, { name: name.name, kind: "set", range: name.range, binding })
  }

  private resolveExpr(expr: ast.Expr | null | undefined): void {
    if (!expr) return
    walkExpr(expr, (e) => {
      if (e.type !== "Variable") return
      if (this.macros > 0) this.resolution.inMacro.add(e)
      const v = this.lookup(e.name)
      if (v) this.resolution.variables.set(e, v)
    })
  }

  private resolve(node: ast.Node): void {
    for (const expr of nodeExpressions(node)) this.resolveExpr(expr)
  }

  private reached(): never {
    const variables = new Map<string, VariableInScope>()
    let first = this.frames.length - 1
    while (first > 0 && !this.frames[first].local) first--
    for (let i = first; i < this.frames.length; i++)
      for (const [name, v] of this.frames[i].vars) {
        if (!v) continue
        // A name set again in an inner scope keeps its place, with the inner variable.
        variables.delete(name)
        variables.set(name, v)
      }
    const enclosing = [...this.enclosing]
    throw new Reached({
      variables: [...variables.values()],
      enclosing,
      inFor: enclosing.some((s) => s.type === "For"),
      inMacro: enclosing.some((s) => s.type === "Macro"),
      inBlock: enclosing.some((s) => s.type === "Block"),
    })
  }

  /**
   * Runs alternatives that start from the same variables; afterwards any one's may exist, and of
   * two, the one set later in the template is the nearest before what follows. The largest runs
   * last and is not undone; only what the others changed is put back after it. Each change is
   * then put back only from the smaller alternatives around it, which keeps deep nesting from
   * taking more than about n log n steps.
   */
  private branches(alternatives: { size: number; run: () => void }[]): void {
    if (alternatives.length === 0) return
    let largest = 0
    for (let i = 1; i < alternatives.length; i++)
      if (alternatives[i].size > alternatives[largest].size) largest = i
    const mark = this.log.length
    /** What the other alternatives left in each scope, with the value from before them. */
    const others = new Map<
      Frame,
      Map<string, { before?: VariableInScope; after?: VariableInScope }>
    >()
    alternatives.forEach((alternative, index) => {
      if (index === largest) return
      alternative.run()
      for (let i = mark; i < this.log.length; i++) {
        const [frame, name, previous] = this.log[i]
        if (!this.alive.has(frame)) continue
        let names = others.get(frame)
        if (!names) {
          names = new Map()
          others.set(frame, names)
        }
        const after = frame.vars.get(name)
        const change = names.get(name)
        if (!change) names.set(name, { before: previous, after })
        else if (later(after, change.after)) change.after = after
      }
      this.restore(mark)
    })
    alternatives[largest].run()
    for (const [frame, names] of others)
      for (const [name, { before, after }] of names) {
        const current = frame.vars.get(name)
        if (after && (current === before || later(after, current))) this.put(frame, after)
      }
  }

  private body(nodes: ast.Node[], probe: boolean): void {
    const offset = this.offset as number
    for (const node of nodes) {
      if (!probe) {
        this.node(node, false)
        continue
      }
      if (offset <= node.range.start) this.reached()
      // A statement that is never closed runs to the end of what follows it.
      const open = childBodies(node).length > 0 && !("closeRange" in node && node.closeRange)
      if (offset < node.range.end || (offset === node.range.end && open)) {
        this.node(node, true)
        this.reached()
      }
      this.node(node, false)
    }
    if (probe) this.reached()
  }

  private node(node: ast.Node, probe: boolean): void {
    const offset = this.offset as number
    if (node.type === "Text" || node.type === "Comment") return
    if (node.type === "Print") {
      if (probe) this.reached()
      this.resolve(node)
      return
    }
    if (probe) this.enclosing.push(node)
    const inHeader = probe && offset < node.openRange.end
    switch (node.type) {
      case "Set":
        if (probe) this.reached()
        this.resolve(node)
        if (node.name) this.assign(node.name)
        return
      case "For": {
        this.resolve(node)
        if (inHeader) this.reached()
        // At the `{% else %}` tag the loop's scope is gone; at `{% endfor %}` it is not yet.
        const inBody =
          probe &&
          (node.elseRange
            ? offset < node.elseRange.start
            : offset <= (node.closeRange?.start ?? node.range.end))
        const inElse =
          probe &&
          !!node.elseRange &&
          offset >= node.elseRange.end &&
          offset <= (node.closeRange?.start ?? node.range.end)
        if (probe && !inBody && !inElse) this.reached()
        const loop = () => {
          this.push(false)
          const frame = this.frames[this.frames.length - 1]
          if (node.variable) {
            this.introduce(frame, {
              name: node.variable.name,
              kind: "loop-variable",
              range: node.variable.range,
            })
            this.introduce(frame, {
              name: "loop",
              kind: "loop",
              range: node.tagRange,
              detail: "loop.index, loop.length, loop.first, loop.last, loop.revindex",
            })
          }
          this.body(node.body, inBody)
          this.pop()
        }
        if (node.elseBody && node.elseRange) {
          const elseBody = node.elseBody
          const elseStart = node.elseRange.start
          this.branches([
            { size: elseStart - node.range.start, run: loop },
            { size: node.range.end - elseStart, run: () => this.body(elseBody, inElse) },
          ])
        } else loop()
        return
      }
      case "If": {
        this.resolve(node)
        let branch = -1
        if (probe && !inHeader)
          branch = node.branches.findIndex(
            (b) => offset >= (b.body[0]?.range.start ?? b.range.end) && offset <= b.range.end,
          )
        if (probe && branch === -1) this.reached()
        this.branches(
          node.branches.map((b, i) => ({
            size: b.range.end - b.range.start,
            run: () => this.body(b.body, i === branch),
          })),
        )
        return
      }
      case "Macro": {
        const frame = this.push(true)
        this.macros++
        for (const p of node.params) {
          // A default sees the parameters before it, not its own.
          if (
            probe &&
            p.default &&
            offset >= p.default.range.start &&
            offset <= p.default.range.end
          )
            this.reached()
          this.resolveExpr(p.default)
          this.introduce(frame, { name: p.name.name, kind: "macro-parameter", range: p.name.range })
        }
        if (inHeader) this.reached()
        this.body(node.body, probe)
        this.macros--
        this.pop()
        return
      }
      case "Import":
        this.resolve(node)
        if (inHeader || probe) this.reached()
        // Imported in a loop or a macro: put into the scope it runs in, from here on.
        if (node.alias && this.frames.length > 1) {
          const imp = this.model.imports.find((i) => i.ref.statement === node)
          if (imp) this.introduce(this.frames[this.frames.length - 1], this.aliasOf(imp))
        }
        return
      default: {
        this.resolve(node)
        if (inHeader) this.reached()
        // The other statements have no scope of their own: their bodies run in order.
        const bodies = childBodies(node)
        if (probe && bodies.length === 0) this.reached()
        for (const child of bodies) this.body(child, probe)
      }
    }
  }
}

/** Variables and enclosing statements visible at an offset. */
export function scopeAt(template: ast.Template, model: TemplateModel, offset: number): Scope {
  try {
    new ScopeWalk(template, model, offset).run()
  } catch (e) {
    if (e instanceof Reached) return e.scope
    throw e
  }
  throw new Error("the walk ends where it was asked to")
}

/**
 * The variable each variable expression refers to, as `scopeAt` at the start of the expression
 * finds it, for all of them in one walk, and which `set`s and uses are one variable.
 */
export function resolveVariables(template: ast.Template, model: TemplateModel): Resolution {
  const scopes = new ScopeWalk(template, model)
  scopes.run()
  return scopes.resolution
}
