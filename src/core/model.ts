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
  /** Where it is introduced and every `set` of it, in no particular order. */
  sites: ast.Range[]
  /** Set while the walk runs when two bindings turn out to be one variable; see `merge`. */
  merged?: VariableBinding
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
 * One scope of Pebble's `ScopeChain`. Only the template, a for loop's body, an embed's body and
 * a macro have one; a macro's is local, so looking a name up stops there.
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

/** A variable expression read in a loop body, which the next round may read differently. */
interface Use {
  expr?: ast.VariableExpr
  v?: VariableInScope
  /** The depth of the scope it was found in, or -1. */
  depth: number
}

/**
 * A for loop being walked. Pebble pushes one scope for all its rounds, so a name set late in the
 * body is what a use earlier in the body reads on the next round.
 */
interface Loop {
  frame: Frame
  /** The loop variable and `loop`, which each round puts again before the body. */
  fresh: Set<string>
  /** How many macros are open around it: uses inside a macro defined in the loop don't count. */
  macros: number
  uses: Map<string, Use[]>
  /**
   * Sets in the body that made a new variable, by name: on the next round they change the
   * variable that exists by then, if one does.
   */
  sets: Map<string, VariableBinding[]>
  /**
   * Names the body set in scopes outside the loop, with the outermost depth: with the names in
   * the loop's own scope, the only ones the next round can read differently.
   */
  outside: Map<string, number>
}

/** What `scopeAt` gives, gathered where the walk passes the offset. */
interface Snapshot {
  variables: Map<string, VariableInScope>
  enclosing: ast.Statement[]
  /** The loops around the offset, whose later sets the next round sees there. */
  loops: Set<Loop>
}

/** Whether `a` is set further on in the template than `b`. */
const later = (a?: VariableInScope, b?: VariableInScope) =>
  (a?.range?.start ?? -1) > (b?.range?.start ?? -1)

/** The binding that stands for `b` and every binding merged into it. */
function find(b: VariableBinding): VariableBinding {
  let root = b
  while (root.merged) root = root.merged
  return root
}

/** Statements that never close run to the end of what follows them. */
const inside = (node: ast.Node, offset: number) =>
  offset > node.range.start &&
  (offset < node.range.end ||
    (offset === node.range.end &&
      childBodies(node).length > 0 &&
      !("closeRange" in node && node.closeRange)))

/**
 * Walks the template in the order Pebble runs it and follows its scoping rules (see
 * `ScopeChain`, `ForNode`, `SetNode`, `MacroNode`, `BodyNode` and `embedTemplate` in Pebble):
 *
 * - A for loop evaluates its iterable before it pushes the loop's scope, keeps that scope for
 *   all its rounds and runs its `else` in the scope around it. Each round puts the loop variable
 *   and `loop` again; any other name set in the body is still there on the next round.
 * - A macro runs in a local scope that stops lookups: the template's variables, `_context` and
 *   `import … as` aliases do not reach it. A parameter's default sees the parameters before it.
 * - An embed's body runs in a scope of its own.
 * - `set` writes to the nearest scope that has the name. If none has it, it creates it in the
 *   macro's scope inside a macro, else in the innermost scope. So a `set` in an `if` or a
 *   `block` writes to the scope around it.
 * - A template that extends another runs only its top-level `set`s and imports; its blocks run
 *   later, from the parent, after all of them.
 *
 * Only one branch of an `if`, and either a for loop's body or its `else`, runs, so each starts
 * from the variables before it, and after it any branch's variables may exist.
 *
 * With an `offset`, it also notes what is visible there.
 */
class ScopeWalk {
  readonly resolution: Resolution = {
    variables: new Map(),
    inMacro: new Set(),
    bindings: new Map(),
  }
  snapshot?: Snapshot
  private readonly frames: Frame[] = []
  private readonly alive = new Set<Frame>()
  /**
   * The frames that have each name, outermost first, so a name is found without looking
   * through every scope around it: deep loops would otherwise take quadratic time.
   */
  private readonly holders = new Map<string, Frame[]>()
  /** Where the innermost macro's scope is, below which nothing is visible. */
  private readonly locals: number[] = [0]
  private readonly loops: Loop[] = []
  private readonly enclosing: ast.Statement[] = []
  private macros = 0
  /** Every change to a frame, with what it replaced, so branches can be undone. */
  private readonly log: [Frame, string, VariableInScope | undefined][] = []
  /** Imports inside a loop or a macro, which put their alias where they run. */
  private readonly nestedImports = new Set<ast.Node>()
  private readonly importOf = new Map<ast.Node, ImportInfo>()
  /** Blocks of a child template walked on their own, after the statement around them. */
  private readonly deferred = new Set<ast.Node>()

  constructor(
    private readonly template: ast.Template,
    private readonly model: TemplateModel,
    private readonly offset?: number,
  ) {}

  run(): void {
    const root = this.push(false)
    this.put(root, { name: "_context", kind: "context", detail: "the template's context" })
    walk(this.template.body, (node, parents) => {
      if (
        node.type === "Import" &&
        parents.some((p) => p.type === "For" || p.type === "Macro" || p.type === "Embed")
      )
        this.nestedImports.add(node)
    })
    for (const imp of this.model.imports) this.importOf.set(imp.ref.statement, imp)
    // Aliases imported outside loops, macros and embeds: visible in the whole template.
    for (const imp of this.model.imports)
      if (imp.kind === "import" && imp.alias && !this.nestedImports.has(imp.ref.statement))
        this.introduce(root, this.aliasOf(imp))
    const probe = this.offset !== undefined
    const body = this.template.body
    if (body.some((n) => n.type === "Extends")) {
      // A child template: its top-level sets and imports run first, then each of the rest
      // from there, as the parent may render its blocks in any order.
      const first = (n: ast.Node) => n.type === "Set" || n.type === "Import"
      for (const node of body) if (first(node)) this.node(node, this.probing(node))
      for (const node of body) {
        if (first(node)) continue
        // A block inside a top-level for, if or filter: that statement never runs, and the
        // parent renders the block from the template's variables.
        // Blocks in a macro or an embed belong to them.
        const blocks: ast.Node[] = []
        if (node.type !== "Macro" && node.type !== "Embed")
          for (const child of childBodies(node))
            walk(child, (n, parents) => {
              const owned = parents.some(
                (p) => p.type === "Block" || p.type === "Macro" || p.type === "Embed",
              )
              if (n.type === "Block" && !owned) blocks.push(n)
            })
        const reached = blocks.find((b) => this.probing(b))
        for (const b of blocks) this.deferred.add(b)
        const mark = this.log.length
        this.node(node, !reached && this.probing(node))
        this.restore(mark)
        for (const b of blocks) {
          this.deferred.delete(b)
          this.node(b, b === reached)
          this.restore(mark)
        }
      }
      if (probe) this.capture()
    } else this.body(body, probe)
    this.finish()
  }

  private probing(node: ast.Node): boolean {
    return this.offset !== undefined && !this.snapshot && inside(node, this.offset)
  }

  /** Makes every merged binding point at the one that stands for it. */
  private finish(): void {
    for (const v of this.resolution.variables.values()) if (v.binding) v.binding = find(v.binding)
    for (const [start, b] of this.resolution.bindings) this.resolution.bindings.set(start, find(b))
    for (const v of this.snapshot?.variables.values() ?? [])
      if (v.binding) v.binding = find(v.binding)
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

  /**
   * A new variable, with a binding of its own, except that aliases of one name in one scope are
   * one variable. `loop` has no place to rename.
   */
  private introduce(frame: Frame, v: VariableInScope): void {
    const named = v.range && v.kind !== "loop"
    const shared = v.kind === "import-alias" ? frame.slots.get(v.name) : undefined
    const binding: VariableBinding = shared ? find(shared) : { sites: [] }
    if (named && v.range) {
      binding.sites.push(v.range)
      this.resolution.bindings.set(v.range.start, binding)
      frame.slots.set(v.name, binding)
    }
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

  /** Two bindings that one use may read are one variable: a rename must change both. */
  private merge(a?: VariableBinding, b?: VariableBinding): void {
    if (!a || !b) return
    let ra = find(a)
    let rb = find(b)
    if (ra === rb) return
    if (ra.sites.length < rb.sites.length) [ra, rb] = [rb, ra]
    ra.sites.push(...rb.sites)
    rb.sites = []
    rb.merged = ra
  }

  /** `set name`: the scope that has the name, else the macro's, else the innermost. */
  private assign(name: ast.Identifier): void {
    const holder = this.holder(name.name)
    const innermostLocal = this.locals[this.locals.length - 1]
    const target =
      holder ??
      (innermostLocal > 0 ? this.frames[innermostLocal] : this.frames[this.frames.length - 1])
    const existing = holder?.vars.get(name.name)
    // Setting `loop` or `_context` makes a variable of its own: the built-in has no name to
    // rename with it.
    const joined =
      existing?.binding && existing.kind !== "loop" && existing.kind !== "context"
        ? existing.binding
        : undefined
    const binding = find(joined ?? target.slots.get(name.name) ?? { sites: [] })
    target.slots.set(name.name, binding)
    binding.sites.push(name.range)
    this.resolution.bindings.set(name.range.start, binding)
    this.put(target, { name: name.name, kind: "set", range: name.range, binding })
    const loop = this.loops[this.loops.length - 1]
    if (loop && loop.macros === this.macros) {
      if (target.depth < loop.frame.depth)
        loop.outside.set(name.name, Math.min(target.depth, loop.outside.get(name.name) ?? Infinity))
      if (!existing) {
        const sets = loop.sets.get(name.name)
        if (sets) sets.push(binding)
        else loop.sets.set(name.name, [binding])
      }
    }
  }

  private resolveExpr(expr: ast.Expr | null | undefined): void {
    if (!expr) return
    walkExpr(expr, (e) => {
      if (e.type !== "Variable") return
      if (this.macros > 0) this.resolution.inMacro.add(e)
      const holder = this.holder(e.name)
      const v = holder?.vars.get(e.name)
      if (v) this.resolution.variables.set(e, v)
      const loop = this.loops[this.loops.length - 1]
      if (loop && loop.macros === this.macros) {
        const uses = loop.uses.get(e.name)
        const use = { expr: e, v, depth: holder?.depth ?? -1 }
        if (uses) uses.push(use)
        else loop.uses.set(e.name, [use])
      }
    })
  }

  private resolve(node: ast.Node): void {
    for (const expr of nodeExpressions(node)) this.resolveExpr(expr)
  }

  /** Notes what is visible here, the first time the walk reaches the offset. */
  private capture(): void {
    if (this.snapshot) return
    const variables = new Map<string, VariableInScope>()
    const first = this.locals[this.locals.length - 1]
    for (let i = first; i < this.frames.length; i++)
      for (const [name, v] of this.frames[i].vars) {
        if (!v) continue
        // An inner scope's variable of the same name hides the outer one and comes after it.
        variables.delete(name)
        variables.set(name, v)
      }
    this.snapshot = {
      variables,
      enclosing: [...this.enclosing],
      loops: new Set(this.loops.filter((l) => l.macros === this.macros)),
    }
  }

  /**
   * At the end of a loop body: a use before a set of the same name in the body reads, on the
   * next round, what that set wrote. Uses that are still open pass on to the loop around.
   */
  private closeLoop(loop: Loop): void {
    // Only the names in the loop's scope or set outside it can read differently next round, so
    // the work does not grow with the names inner loops set in their own scopes.
    const names: string[] = []
    for (const [name, v] of loop.frame.vars) if (v) names.push(name)
    for (const name of loop.outside.keys()) if (!loop.frame.vars.get(name)) names.push(name)
    for (const name of names) {
      const holder = this.holder(name)
      const now = holder?.vars.get(name)
      if (!holder || !now) continue
      // Each round puts the loop variable and `loop` again before the body.
      if (holder === loop.frame && loop.fresh.has(name)) continue
      for (const use of loop.uses.get(name) ?? []) {
        // Found in a scope inside the loop, which the next round makes again.
        if (use.depth > loop.frame.depth) continue
        if (!use.v) {
          use.v = now
          use.depth = holder.depth
          if (use.expr) this.resolution.variables.set(use.expr, now)
        } else if (use.v !== now) this.merge(use.v.binding, now.binding)
      }
      // A set that made a new variable finds this one on the next round and changes it.
      for (const made of loop.sets.get(name) ?? []) this.merge(made, now.binding)
      const snapshot = this.snapshot
      if (snapshot?.loops.has(loop) && !snapshot.variables.has(name))
        snapshot.variables.set(name, now)
    }
    const parent = this.loops[this.loops.length - 1]
    if (!parent || parent.macros !== loop.macros) return
    // Merged smaller into larger, so a use passes from loop to loop only a few times.
    if (loop.uses.size > parent.uses.size) [loop.uses, parent.uses] = [parent.uses, loop.uses]
    for (const [name, uses] of loop.uses) {
      const open = uses.filter((u) => u.depth < loop.frame.depth)
      if (open.length === 0) continue
      const target = parent.uses.get(name)
      if (!target) parent.uses.set(name, open)
      else if (target.length >= open.length) target.push(...open)
      else {
        open.push(...target)
        parent.uses.set(name, open)
      }
    }
    if (loop.sets.size > parent.sets.size) [loop.sets, parent.sets] = [parent.sets, loop.sets]
    for (const [name, sets] of loop.sets) {
      const target = parent.sets.get(name)
      if (!target) parent.sets.set(name, sets)
      else if (target.length >= sets.length) target.push(...sets)
      else {
        sets.push(...target)
        parent.sets.set(name, sets)
      }
    }
    if (loop.outside.size > parent.outside.size)
      [loop.outside, parent.outside] = [parent.outside, loop.outside]
    for (const [name, depth] of loop.outside)
      if (depth < parent.frame.depth)
        parent.outside.set(name, Math.min(depth, parent.outside.get(name) ?? Infinity))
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
      if (probe && !this.snapshot) {
        if (offset <= node.range.start) this.capture()
        else if (inside(node, offset)) {
          this.node(node, true)
          this.capture()
          continue
        }
      }
      this.node(node, false)
    }
    if (probe) this.capture()
  }

  private node(node: ast.Node, probe: boolean): void {
    const offset = this.offset as number
    if (node.type === "Text" || node.type === "Comment" || this.deferred.has(node)) return
    if (node.type === "Print") {
      if (probe) this.capture()
      this.resolve(node)
      return
    }
    if (probe && !this.snapshot) this.enclosing.push(node)
    const inHeader = probe && offset < node.openRange.end
    switch (node.type) {
      case "Set":
        if (probe) this.capture()
        this.resolve(node)
        if (node.name) this.assign(node.name)
        return
      case "For": {
        this.resolve(node)
        if (inHeader) this.capture()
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
        if (probe && !inBody && !inElse) this.capture()
        const loop = () => {
          const frame = this.push(false)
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
          const record: Loop = {
            frame,
            fresh: new Set(node.variable ? [node.variable.name, "loop"] : []),
            macros: this.macros,
            uses: new Map(),
            sets: new Map(),
            outside: new Map(),
          }
          this.loops.push(record)
          this.body(node.body, inBody)
          this.loops.pop()
          this.closeLoop(record)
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
        if (probe && branch === -1) this.capture()
        this.branches(
          node.branches.map((b, i) => ({
            size: b.range.end - b.range.start,
            run: () => this.body(b.body, probe && i === branch),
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
            this.capture()
          this.resolveExpr(p.default)
          this.introduce(frame, { name: p.name.name, kind: "macro-parameter", range: p.name.range })
        }
        if (inHeader) this.capture()
        this.body(node.body, probe)
        this.macros--
        this.pop()
        return
      }
      case "Embed":
        this.resolve(node)
        if (inHeader) this.capture()
        this.push(false)
        this.body(node.body, probe)
        this.pop()
        return
      case "Import": {
        this.resolve(node)
        if (probe) this.capture()
        const imp = this.importOf.get(node)
        if (!node.alias || !imp) return
        const frame = this.frames[this.frames.length - 1]
        // Imported in a loop, a macro or an embed: put into the scope it runs in, from here on.
        if (this.nestedImports.has(node)) {
          this.introduce(frame, this.aliasOf(imp))
        } else {
          // Known everywhere, but from here on it is the import again, whatever was set before.
          const binding = this.resolution.bindings.get(node.alias.range.start)
          this.put(frame, { ...this.aliasOf(imp), binding })
        }
        return
      }
      default: {
        this.resolve(node)
        if (inHeader) this.capture()
        // The other statements have no scope of their own: their bodies run in order.
        const bodies = childBodies(node)
        if (probe && bodies.length === 0) this.capture()
        for (const child of bodies) this.body(child, probe)
      }
    }
  }
}

/** Variables and enclosing statements visible at an offset. */
export function scopeAt(template: ast.Template, model: TemplateModel, offset: number): Scope {
  const scopes = new ScopeWalk(template, model, offset)
  scopes.run()
  const snapshot = scopes.snapshot as Snapshot
  const enclosing = snapshot.enclosing
  return {
    variables: [...snapshot.variables.values()],
    enclosing,
    inFor: enclosing.some((s) => s.type === "For"),
    inMacro: enclosing.some((s) => s.type === "Macro"),
    inBlock: enclosing.some((s) => s.type === "Block"),
  }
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
