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
  /** In a loop's scope: the loop variable and `loop`, which each round puts again. */
  fresh?: Set<string>
}

/**
 * A for loop being walked. Pebble pushes one scope for all its rounds, so a name set late in the
 * body is what a use earlier in the body reads on the next round.
 */
interface Loop {
  frame: Frame
  /** How many macros are open around it: uses inside a macro defined in the loop don't count. */
  macros: number
  /** Once closed, the loop around it in the same macro, whose rounds include its own. */
  closedInto?: Loop | null
  /** Groups with uses not found yet that a set in the body may answer at the end. */
  open: Group[]
}

/**
 * The uses and sets of one name in a loop body that the next round may tie to a later set of
 * that name. A set that reaches the loop merges them into its variable; at the end of the loop,
 * uses not found are what that set wrote.
 */
interface Group {
  loop: Loop
  /** Variable expressions that found nothing on the first round. */
  uses: ast.VariableExpr[]
  /**
   * The variables the uses found and the sets made, which a later set that reaches the loop
   * makes one with itself. Until then they stay apart: a set in an embed makes a new variable
   * each round, unless one exists by then.
   */
  bindings: VariableBinding[]
  /** Set when folded into another group. */
  into?: Group
}

/** What `scopeAt` gives, gathered where the walk passes the offset. */
interface Snapshot {
  variables: Map<string, VariableInScope>
  enclosing: ast.Statement[]
  /** The loops around the offset still open, innermost last. */
  loops: Loop[]
  macros: number
  /** Names only the next round makes visible at the offset, with the loop that first did. */
  later: Map<string, Loop>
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
  /** By name, the groups of the loops still open, innermost last. */
  private readonly groups = new Map<string, Group[]>()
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
        // Blocks in a macro, an embed or another block belong to them.
        const blocks: ast.Node[] = []
        if (node.type !== "Macro" && node.type !== "Embed" && node.type !== "Block")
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
    return this.offset !== undefined && inside(node, this.offset)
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
   * A new variable, with a binding of its own, except that aliases, or parameters, of one name in
   * one scope are one variable. `loop` has no place to rename.
   */
  private introduce(frame: Frame, v: VariableInScope): void {
    const named = v.range && v.kind !== "loop"
    // Two aliases, or two parameters, of one name in one scope are the same entry of it.
    const shared =
      v.kind === "import-alias" || v.kind === "macro-parameter"
        ? frame.slots.get(v.name)
        : undefined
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
    // The variable this scope has had by that name. `loop` and `_context` have none, so setting
    // them makes a variable of its own: the built-in has no name to rename with it.
    const binding = find(target.slots.get(name.name) ?? { sites: [] })
    target.slots.set(name.name, binding)
    binding.sites.push(name.range)
    this.resolution.bindings.set(name.range.start, binding)
    this.put(target, { name: name.name, kind: "set", range: name.range, binding })
    this.wrote(name.name, binding, target.depth)
    // A set that made a new variable finds the one that exists by the next round.
    if (!existing) this.join(name.name, binding)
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
      // Found in the innermost loop's own scope or one inside it: what put it there runs again
      // before the use on every round, and a set among them that would change an outer variable
      // instead is tied to it by itself. The next round finds the same.
      if (!loop || (holder && holder.depth >= loop.frame.depth)) return
      // Also when a set in the body changed it: the next round starts from the new item again.
      if (holder?.fresh?.has(e.name)) return
      if (v) {
        if (v.binding) this.join(e.name, v.binding)
      } else this.join(e.name, undefined, e)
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
      loops: this.loops.filter((l) => l.macros === this.macros),
      macros: this.macros,
      later: new Map(),
    }
  }

  /** The open loop a group's uses belong to now, or undefined once its macro has ended. */
  private loopOf(group: Group): Loop | undefined {
    let loop: Loop | null | undefined = group.loop
    while (loop?.closedInto !== undefined) loop = loop.closedInto
    // Every closed loop on the way now points at the one found, so no chain is walked twice.
    for (
      let step: Loop | null | undefined = group.loop;
      step && step !== loop && step.closedInto !== undefined;
    ) {
      const next: Loop | null | undefined = step.closedInto
      step.closedInto = loop ?? null
      step = next
    }
    if (loop) group.loop = loop
    return loop ?? undefined
  }

  /** Adds a use or a set of `name` to the group of the innermost loop. */
  private join(name: string, binding?: VariableBinding, use?: ast.VariableExpr): void {
    const loop = this.loops[this.loops.length - 1]
    if (!loop || loop.macros !== this.macros) return
    let groups = this.groups.get(name)
    if (!groups) {
      groups = []
      this.groups.set(name, groups)
    }
    let top = groups[groups.length - 1]
    if (!top || this.loopOf(top) !== loop) {
      top = { loop, uses: [], bindings: [] }
      groups.push(top)
    }
    if (binding) {
      const last = top.bindings[top.bindings.length - 1]
      if (!last || find(last) !== find(binding)) top.bindings.push(binding)
    }
    if (use) {
      if (top.uses.length === 0) loop.open.push(top)
      top.uses.push(use)
    }
  }

  /**
   * `name` was set, or imported, into the scope at `depth`. The loops whose scope is that one or
   * inside it read it on their next round, so their groups for the name become one, with it.
   */
  private wrote(name: string, binding: VariableBinding | undefined, depth: number): void {
    const snapshot = this.snapshot
    const around = snapshot?.loops[snapshot.loops.length - 1]
    if (snapshot && around && snapshot.macros === this.macros && depth <= around.frame.depth) {
      // As for a use there: the last set in the innermost loop that reaches it.
      const v = this.holder(name)?.vars.get(name)
      const first = snapshot.later.get(name)
      if (v && (first ? first === around : !snapshot.variables.has(name))) {
        snapshot.variables.set(name, v)
        snapshot.later.set(name, around)
      }
    }
    const groups = this.groups.get(name)
    if (!groups || !binding) return
    let folded: Group | undefined
    while (groups.length > 0) {
      const top = groups[groups.length - 1]
      const loop = this.loopOf(top)
      if (!loop) {
        groups.pop()
        continue
      }
      if (loop.macros !== this.macros || loop.frame.depth < depth) break
      groups.pop()
      if (!folded) folded = top
      else {
        // `folded` is inside `top`'s loop: keep the outer group, with both groups' uses.
        if (top.bindings.length < folded.bindings.length)
          [top.bindings, folded.bindings] = [folded.bindings, top.bindings]
        top.bindings.push(...folded.bindings)
        folded.bindings = []
        if (top.uses.length < folded.uses.length) [top.uses, folded.uses] = [folded.uses, top.uses]
        top.uses.push(...folded.uses)
        folded.uses = []
        folded.into = top
        if (top.uses.length > 0) this.loopOf(top)?.open.push(top)
        folded = top
      }
    }
    if (!folded) return
    for (const b of folded.bindings) this.merge(b, binding)
    folded.bindings = [find(binding)]
    groups.push(folded)
    // Its uses that found nothing are what this set wrote, at the end of the loop it is in now.
    if (folded.uses.length > 0) this.loopOf(folded)?.open.push(folded)
  }

  /**
   * At the end of a loop body: uses that found nothing read, on the next round, what a later set
   * in the body wrote. The loop's groups then belong to the loop around it.
   */
  private closeLoop(loop: Loop): void {
    for (const group of loop.open) {
      if (group.into || group.uses.length === 0 || this.loopOf(group) !== loop) continue
      const name = group.uses[0].name
      const holder = this.holder(name)
      const now = holder?.vars.get(name)
      if (!holder || !now || holder.depth > loop.frame.depth) continue
      for (const use of group.uses) this.resolution.variables.set(use, now)
      group.uses = []
      if (now.binding) group.bindings.push(now.binding)
    }
    loop.open = []
    const parent = this.loops[this.loops.length - 1]
    loop.closedInto = parent && parent.macros === loop.macros ? parent : null
    const snapshot = this.snapshot
    if (snapshot?.loops[snapshot.loops.length - 1] === loop) snapshot.loops.pop()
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
        if (after && (current === before || later(after, current))) {
          this.put(frame, after)
          // The other branch's set, which loops around read on their next round as well.
          this.wrote(name, after.binding, frame.depth)
        }
      }
  }

  private body(nodes: ast.Node[], probe: boolean): void {
    const offset = this.offset as number
    for (const node of nodes) {
      if (probe) {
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
    if (probe) this.enclosing.push(node)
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
          frame.fresh = new Set(node.variable ? ["loop", node.variable.name] : [])
          if (node.variable) {
            // Pebble puts `loop` first, so a loop variable named `loop` hides it.
            this.introduce(frame, {
              name: "loop",
              kind: "loop",
              range: node.tagRange,
              detail: "loop.index, loop.length, loop.first, loop.last, loop.revindex",
            })
            this.introduce(frame, {
              name: node.variable.name,
              kind: "loop-variable",
              range: node.variable.range,
            })
          }
          const record: Loop = {
            frame,
            macros: this.macros,
            open: [],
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
        if (this.nestedImports.has(node)) this.introduce(frame, this.aliasOf(imp))
        else {
          // Known everywhere, but from here on it is the import again, whatever was set before.
          const binding = this.resolution.bindings.get(node.alias.range.start)
          this.put(frame, { ...this.aliasOf(imp), binding })
        }
        // A use before it in a loop body reads it on the next round.
        this.wrote(
          node.alias.name,
          this.resolution.bindings.get(node.alias.range.start),
          frame.depth,
        )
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
