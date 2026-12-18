import { type Analysis, ast } from "../../../src/core"

/**
 * A small model of how Pebble runs a template, written apart from `ScopeWalk` to check it. It
 * follows Pebble's `ScopeChain` (`get` and `set` stop at a local scope, `put` writes to the
 * innermost), tries every branch of every `if`, and runs each loop 0, 1 and 2 times. For every
 * variable it reads, it notes which `set`, loop variable, parameter or alias wrote the value, by
 * where that name starts, or "none".
 */
export interface Runs {
  /** By the start of each variable expression: what it may read. */
  reads: Map<number, Set<string>>
  /** By the start of each name that writes: the scope entries it may write, as `scope:name`. */
  writes: Map<number, Set<string>>
}

interface Frame {
  id: string
  local: boolean
  vars: Map<string, string>
}
type State = Frame[]

const copy = (state: State): State =>
  state.map((f) => ({ id: f.id, local: f.local, vars: new Map(f.vars) }))
const key = (state: State) =>
  state.map((f) => `${f.id}${f.local ? "!" : ""}{${[...f.vars].sort().join(";")}}`).join("|")

export class TooManyPaths extends Error {}

export function runPebble(analysis: Analysis): Runs {
  const reads = new Map<number, Set<string>>()
  const writes = new Map<number, Set<string>>()
  const note = <K>(m: Map<K, Set<string>>, k: K, v: string) => {
    const set = m.get(k)
    if (set) set.add(v)
    else m.set(k, new Set([v]))
  }
  const get = (state: State, name: string) => {
    for (let i = state.length - 1; i >= 0; i--) {
      const value = state[i].vars.get(name)
      if (value !== undefined) return value
      if (state[i].local) break
    }
    return "none"
  }
  const write = (frame: Frame, name: string, site: string) => {
    frame.vars.set(name, site)
    if (/^\d+$/.test(site)) note(writes, Number(site), `${frame.id}:${name}`)
  }
  const set = (state: State, name: string, site: string) => {
    for (let i = state.length - 1; i >= 0; i--)
      if (state[i].local || state[i].vars.has(name)) return write(state[i], name, site)
    write(state[state.length - 1], name, site)
  }
  const put = (state: State, name: string, site: string) =>
    write(state[state.length - 1], name, site)
  const read = (state: State, expr: ast.Expr | null | undefined) => {
    if (expr)
      ast.walkExpr(expr, (e) => {
        if (e.type === "Variable") note(reads, e.range.start, get(state, e.name))
      })
  }
  const readNode = (state: State, node: ast.Node) => {
    for (const expr of ast.nodeExpressions(node)) read(state, expr)
  }
  let steps = 0
  const distinct = (states: State[]) => [...new Map(states.map((s) => [key(s), s])).values()]

  function body(nodes: ast.Node[], states: State[]): State[] {
    for (const n of nodes) {
      states = distinct(states.flatMap((s) => node(n, s)))
      if (++steps > 20_000 || states.length > 200) throw new TooManyPaths()
    }
    return states
  }

  function node(n: ast.Node, state: State): State[] {
    switch (n.type) {
      case "Set": {
        read(state, n.value)
        const next = copy(state)
        if (n.name) set(next, n.name.name, String(n.name.range.start))
        return [next]
      }
      case "If": {
        readNode(state, n)
        const out = n.branches.flatMap((b) => body(b.body, [copy(state)]))
        if (!n.branches.some((b) => b.keyword === "else")) out.push(state)
        return out
      }
      case "For": {
        read(state, n.iterable)
        const out = n.elseBody ? body(n.elseBody, [copy(state)]) : [state]
        let rounds: State[] = [
          [...copy(state), { id: `for${n.range.start}`, local: false, vars: new Map() }],
        ]
        for (let round = 0; round < 2; round++) {
          rounds = rounds.map((s) => {
            const next = copy(s)
            put(next, "loop", "loop")
            if (n.variable) put(next, n.variable.name, String(n.variable.range.start))
            return next
          })
          rounds = body(n.body, rounds)
          out.push(...rounds.map((s) => s.slice(0, -1)))
        }
        return out
      }
      case "Macro":
        // Run on its own below, as it may be called from anywhere.
        return [state]
      case "Import": {
        readNode(state, n)
        if (!n.alias) return [state]
        const next = copy(state)
        put(next, n.alias.name, String(n.alias.range.start))
        return [next]
      }
      case "Embed": {
        readNode(state, n)
        const inner = [
          ...copy(state),
          { id: `embed${n.range.start}`, local: false, vars: new Map() },
        ]
        return body(n.body, [inner]).map((s) => s.slice(0, -1))
      }
      default:
        readNode(state, n)
        return ast.childBodies(n).reduce((states, b) => body(b, states), [state])
    }
  }

  const template: State = [
    { id: "globals", local: false, vars: new Map([["_context", "context"]]) },
    { id: "template", local: false, vars: new Map() },
  ]
  const top = analysis.ast.body
  if (top.some((n) => n.type === "Extends")) {
    // A child template runs only its top-level sets and imports; the parent renders its blocks
    // afterwards, each from there.
    const after = body(
      top.filter((n) => n.type === "Set" || n.type === "Import"),
      [template],
    )
    ast.walk(top, (n, parents) => {
      const owned = parents.some(
        (p) => p.type === "Block" || p.type === "Macro" || p.type === "Embed",
      )
      if (n.type === "Block" && !owned) body(n.body, after.map(copy))
    })
  } else body(top, [template])
  ast.walk(analysis.ast.body, (n) => {
    if (n.type !== "Macro") return
    const local: Frame = { id: `macro${n.range.start}`, local: true, vars: new Map() }
    const state: State = [...copy(template), local]
    for (const p of n.params) {
      read(state, p.default)
      write(local, p.name.name, String(p.name.range.start))
    }
    state.push({ id: `arguments${n.range.start}`, local: false, vars: new Map() })
    body(n.body, [state])
  })
  return { reads, writes }
}
