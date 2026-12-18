import { describe, expect, test } from "bun:test"
import { posix } from "node:path"
import type { CodeLens, Location } from "vscode-languageserver/node"
import { TextDocument } from "vscode-languageserver-textdocument"
import { type Analysis, analyze, symbolAt, TemplateGraph } from "../../../src/core"
import type { TemplateIndex } from "../../../src/server/templates"
import { WorkspaceFeatures } from "../../../src/server/workspace-features"
import { growth, MAX_RATIO } from "../growth"

/** Workspace features over templates held in memory, each named `/w/<name>`. */
function workspace(files: Record<string, string>) {
  const analyses = new Map<string, Analysis>()
  for (const [name, text] of Object.entries(files)) analyses.set(`/w/${name}`, analyze(text))
  // How often the features ask for a template, which on a real disk each costs a file read or
  // more, so that the growth tests can count them.
  const calls = { resolve: 0, analysisOf: 0 }
  // A name without a suffix finds the `.peb` file, as the template settings would, and a name
  // that starts with `.` is relative to the template it is written in.
  const resolve = async (name: string, from: string | undefined) => {
    calls.resolve++
    const base = name.startsWith(".") && from ? posix.join(posix.dirname(from), name) : `/w/${name}`
    return [base, `${base}.peb`].find((p) => analyses.has(p)) ?? null
  }
  const analysisOf = async (p: string) => {
    calls.analysisOf++
    return analyses.get(p) ?? null
  }
  const index = {
    graph: () => new TemplateGraph(resolve, analysisOf, async () => [...analyses.keys()]),
    resolver: () => resolve,
    analysisOf,
    displayName: (p: string) => p.slice("/w/".length),
  }
  const features = new WorkspaceFeatures(index as unknown as TemplateIndex)
  const settings = { templateRoots: [], templateSuffixes: [] }
  const open = (name: string) => {
    const analysis = analyses.get(`/w/${name}`) as Analysis
    const doc = TextDocument.create(`file:///w/${name}`, "pebble", 0, analysis.text)
    return { doc, analysis, filePath: `/w/${name}` }
  }
  return {
    calls,
    codeLenses: (name: string) => {
      const { doc, analysis, filePath } = open(name)
      return features.codeLenses(doc, filePath, analysis, settings, [])
    },
    /** References to the symbol at the first `at` in the file. */
    references: (name: string, at: string, forRename = false) => {
      const { doc, analysis, filePath } = open(name)
      const symbol = symbolAt(analysis, analysis.text.indexOf(at))
      if (!symbol) throw new Error(`no symbol at ${at}`)
      return features.references(doc, filePath, analysis, symbol, settings, [], forRename)
    },
  }
}

const where = (l: Location) =>
  `${l.uri.slice("file:///w/".length)}:${l.range.start.line}:${l.range.start.character}-${l.range.end.character}`
const describeLens = (lens: CodeLens) => {
  const [, , third] = lens.command?.arguments ?? []
  const targets = Array.isArray(third) ? ` [${third.map(where).join(", ")}]` : ""
  return `${lens.range.start.line}:${lens.range.start.character} ${lens.command?.title}${targets}`
}

const FILES = {
  "base.peb":
    "{% block head %}{% endblock %}\n{% block body %}{% endblock %}\n{% block head %}{% endblock %}",
  "main.peb": [
    '{% extends "base.peb" %}',
    "{% macro m0(a) %}{{ a }}{% endmacro %}",
    "{% macro m1() %}{{ m0(1) }}{% endmacro %}",
    "{% macro m0(b) %}{% endmacro %}",
    "{% block head %}{{ m0(2) }}{{ m1() }}{% endblock %}",
    "{% block body %}{{ m0(3) }}{% endblock %}",
    "{% block foot %}{% endblock %}",
  ].join("\n"),
  "child.peb": '{% extends "main" %}{% block body %}x{% endblock %}{% block foot %}{% endblock %}',
  "other.peb": '{% extends "main.peb" %}{% block body %}{% endblock %}',
  "user.peb": [
    '{% import "main.peb" as t %}{{ t.m0() }}{{ t.m1() }}',
    '{% from "main" import m1 as k, m0 %}{{ k() }}{{ m0() }}{{ m1() }}',
    '{% import "main.peb" as t %}{% import "main.peb" as u %}{{ u.m0() }}',
    '{% from "main.peb" import m1 %}{{ m1() }}',
  ].join("\n"),
  "plain.peb": '{% import "main" as q %}{{ q.m1() }}{{ q.m0() }}',
}

describe("workspace features", () => {
  // Pinned from the implementation that looked up references once per lens and once per
  // import statement, so doing it once for the whole file cannot change what is shown.
  test("code lenses for blocks, macros and the extends tag", async () => {
    const ws = workspace(FILES)
    expect((await ws.codeLenses("main.peb")).map(describeLens)).toEqual([
      "0:0 2 templates extend this template [child.peb:0:0-0, other.peb:0:0-0]",
      "0:0 extends base.peb",
      "4:0 overrides block in base.peb",
      "5:0 overrides block in base.peb",
      "5:0 overridden in 2 templates [child.peb:0:29-33, other.peb:0:33-37]",
      "6:0 overridden in 1 template [child.peb:0:60-64]",
      "1:0 9 usages [main.peb:3:9-11, main.peb:2:19-21, main.peb:4:19-21, main.peb:5:19-21, user.peb:0:33-35, user.peb:2:61-63, user.peb:1:31-33, user.peb:1:48-50, plain.peb:0:41-43]",
      "2:0 8 usages [main.peb:4:30-32, user.peb:3:26-28, user.peb:0:45-47, user.peb:1:58-60, user.peb:3:34-36, user.peb:1:22-24, user.peb:1:39-40, plain.peb:0:29-31]",
      "3:0 9 usages [main.peb:3:9-11, main.peb:2:19-21, main.peb:4:19-21, main.peb:5:19-21, user.peb:0:33-35, user.peb:2:61-63, user.peb:1:31-33, user.peb:1:48-50, plain.peb:0:41-43]",
    ])
  })

  test("references to a macro across the files that import it", async () => {
    const ws = workspace(FILES)
    expect((await ws.references("main.peb", "m0(a)")).map(where)).toEqual([
      "main.peb:1:9-11",
      "main.peb:3:9-11",
      "main.peb:2:19-21",
      "main.peb:4:19-21",
      "main.peb:5:19-21",
      "user.peb:0:33-35",
      "user.peb:2:61-63",
      "user.peb:1:31-33",
      "user.peb:1:48-50",
      "plain.peb:0:41-43",
    ])
    expect((await ws.references("main.peb", "m1()")).map(where)).toEqual([
      "main.peb:2:9-11",
      "main.peb:4:30-32",
      "user.peb:3:26-28",
      "user.peb:0:45-47",
      "user.peb:1:58-60",
      "user.peb:3:34-36",
      "user.peb:1:22-24",
      "user.peb:1:39-40",
      "plain.peb:0:29-31",
    ])
    expect((await ws.references("user.peb", "m0 %}")).map(where)).toEqual([
      "user.peb:1:31-33",
      "user.peb:1:48-50",
      "main.peb:1:9-11",
      "main.peb:3:9-11",
      "main.peb:2:19-21",
      "main.peb:4:19-21",
      "main.peb:5:19-21",
      "plain.peb:0:41-43",
    ])
    expect((await ws.references("user.peb", "m1 %}", true)).map(where)).toEqual([
      "user.peb:3:26-28",
      "user.peb:0:45-47",
      "user.peb:1:58-60",
      "user.peb:3:34-36",
      "main.peb:2:9-11",
      "main.peb:4:30-32",
      "plain.peb:0:29-31",
    ])
  })
})

const HIERARCHY = {
  "base.peb": "{% block b %}{% endblock %}{% block c %}{% endblock %}",
  "a.peb": '{% extends "base" %}{% block b %}a{% endblock %}',
  "b.peb": '{% extends "a.peb" %}{% block b %}b{% endblock %}{% block c %}{% endblock %}',
  "c.peb": '{% extends "base.peb" %}{% block c %}c{% endblock %}',
  "d.peb": '{% extends "e" %}{% block b %}{% endblock %}',
  "e.peb": '{% extends "d" %}{% block b %}{% endblock %}',
  "f.peb": '{% extends "b" %}{% block b %}{% endblock %}',
  "h.peb": '{% extends "h" %}{% block b %}{% endblock %}',
}

describe("templates that extend each other", () => {
  test("a relative name in extends is read from the template it is written in", async () => {
    const ws = workspace({
      "base.peb": "{% block b %}{% endblock %}",
      "x/child.peb": '{% extends "../base" %}{% block b %}{% endblock %}',
    })
    expect((await ws.codeLenses("base.peb")).map(describeLens)).toEqual([
      "0:0 1 template extends this template [x/child.peb:0:0-0]",
      "0:0 overridden in 1 template [x/child.peb:0:32-33]",
    ])
  })

  test("the templates below are listed level by level", async () => {
    const ws = workspace({
      "root.peb": "{% block b %}{% endblock %}",
      "a.peb": '{% extends "root" %}',
      "b.peb": '{% extends "root" %}',
      "c.peb": '{% extends "a" %}',
      "d.peb": '{% extends "b" %}',
    })
    expect((await ws.codeLenses("root.peb")).map(describeLens)).toEqual([
      "0:0 4 templates extend this template [a.peb:0:0-0, b.peb:0:0-0, c.peb:0:0-0, d.peb:0:0-0]",
    ])
  })

  // Pinned from the implementation that listed every template again for each template it found.
  test("code lenses count and list the templates below, through several levels", async () => {
    const ws = workspace(HIERARCHY)
    expect((await ws.codeLenses("base.peb")).map(describeLens)).toEqual([
      "0:0 4 templates extend this template [a.peb:0:0-0, c.peb:0:0-0, b.peb:0:0-0, f.peb:0:0-0]",
      "0:0 overridden in 3 templates [a.peb:0:29-30, b.peb:0:30-31, f.peb:0:26-27]",
      "0:27 overridden in 2 templates [c.peb:0:33-34, b.peb:0:58-59]",
    ])
    expect((await ws.codeLenses("a.peb")).map(describeLens)).toEqual([
      "0:0 2 templates extend this template [b.peb:0:0-0, f.peb:0:0-0]",
      "0:0 extends base.peb",
      "0:20 overrides block in base.peb",
      "0:20 overridden in 2 templates [b.peb:0:30-31, f.peb:0:26-27]",
    ])
    expect((await ws.codeLenses("d.peb")).map(describeLens)).toEqual([
      "0:0 1 template extends this template [e.peb:0:0-0]",
      "0:0 extends e.peb",
      "0:17 overrides block in e.peb",
      "0:17 overridden in 1 template [e.peb:0:26-27]",
    ])
  })

  test("references to a block reach every template below", async () => {
    const ws = workspace(HIERARCHY)
    expect((await ws.references("base.peb", "b %}")).map(where)).toEqual([
      "base.peb:0:9-10",
      "a.peb:0:29-30",
      "b.peb:0:30-31",
      "f.peb:0:26-27",
    ])
    expect((await ws.references("e.peb", "b %}")).map(where)).toEqual([
      "e.peb:0:26-27",
      "d.peb:0:26-27",
    ])
  })
})

describe("macro usages and block overrides at the edges", () => {
  const lib = "{% macro m() %}{% endmacro %}"
  const lens = async (files: Record<string, string>, name: string) =>
    (await workspace(files).codeLenses(name)).map(describeLens)

  test("renaming a macro leaves calls through an alias in another template alone", async () => {
    const ws = workspace({
      "lib.peb": lib,
      "a.peb": '{% from "lib" import m %}{{ m() }}',
      "b.peb": '{% from "lib" import m as n %}{{ n() }}',
    })
    expect((await ws.references("a.peb", "m %}", true)).map(where)).toEqual([
      "a.peb:0:21-22",
      "a.peb:0:28-29",
      "lib.peb:0:9-10",
      "b.peb:0:21-22",
    ])
  })

  test("an import of another template's macro of the same name is not a usage", async () => {
    expect(
      await lens(
        {
          "lib.peb": lib,
          "other.peb": lib,
          "a.peb": '{% import "lib" as t %}{% from "other" import m %}{{ m() }}',
        },
        "lib.peb",
      ),
    ).toEqual(["0:0 0 usages []"])
  })

  test("a call found through two names of the same template counts once", async () => {
    expect(
      await lens(
        {
          "lib.peb": lib,
          "a.peb": '{% import "lib" as t %}{% import "lib.peb" as t %}{{ t.m() }}',
        },
        "lib.peb",
      ),
    ).toEqual(["0:0 1 usage [a.peb:0:55-56]"])
  })

  test("a usage before the import that brings the macro in still counts", async () => {
    expect(
      await lens(
        { "lib.peb": lib, "a.peb": 'abcdefg{{m()}}\n{% from "lib" import m %}' },
        "lib.peb",
      ),
    ).toEqual(["0:0 2 usages [a.peb:1:21-22, a.peb:0:9-10]"])
  })

  test("a call in the file that defines the macro is a usage", async () => {
    expect(await lens({ "lib.peb": `${lib}{{ m() }}` }, "lib.peb")).toEqual([
      "0:0 1 usage [lib.peb:0:32-33]",
    ])
  })

  test("a block overrides the nearest template above that has it", async () => {
    expect(
      await lens(
        {
          "base.peb": "{% block b %}{% endblock %}",
          "mid.peb": '{% extends "base" %}{% block b %}{% endblock %}',
          "child.peb": '{% extends "mid" %}{% block b %}{% endblock %}',
        },
        "child.peb",
      ),
    ).toEqual(["0:0 extends mid.peb (2 levels)", "0:19 overrides block in mid.peb"])
  })

  test("a template that overrides a block twice counts once, at its first", async () => {
    expect(
      await lens(
        {
          "base.peb": "{% block b %}{% endblock %}",
          "child.peb": '{% extends "base" %}{% block b %}{% endblock %}{% block b %}{% endblock %}',
        },
        "base.peb",
      ),
    ).toEqual([
      "0:0 1 template extends this template [child.peb:0:0-0]",
      "0:0 overridden in 1 template [child.peb:0:29-30]",
    ])
  })
})

/** A file of `n` pieces, each made by `piece` from its index. */
const many = (n: number, piece: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => piece(i)).join("")

/** Templates that each extend `base.peb` and override its block. */
const children = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `child${i}.peb`,
      '{% extends "base" %}{% block b %}x{% endblock %}',
    ]),
  )

describe("workspace feature time growth", () => {
  /** Each case makes a workspace of `n` pieces and the request to time on it. */
  const cases: [
    string,
    (n: number) => ReturnType<typeof workspace>,
    (ws: ReturnType<typeof workspace>) => Promise<unknown>,
  ][] = [
    [
      "code lenses for many macros",
      (n) =>
        workspace({
          "main.peb": many(n, (i) => `{% macro m${i}(a) %}{{ a }}{% endmacro %}{{ m${i}(1) }}\n`),
        }),
      (ws) => ws.codeLenses("main.peb"),
    ],
    [
      "references to a macro from a file that imports its template many times",
      (n) =>
        workspace({
          "lib.peb": "{% macro m() %}{% endmacro %}",
          "main.peb": '{% from "lib.peb" import m %}{{ m() }}',
          "importer.peb": many(
            n,
            (i) => `{% import "lib.peb" as t${i} %}{% from "lib" import m %}{{ t${i}.m() }}\n`,
          ),
        }),
      (ws) => ws.references("main.peb", "m %}"),
    ],
    [
      "code lenses for a library of many macros that many templates import",
      (n) =>
        workspace({
          "lib.peb": many(n, (i) => `{% macro m${i}() %}{% endmacro %}\n`),
          ...Object.fromEntries(
            Array.from({ length: n }, (_, i) => [
              `user${i}.peb`,
              `{% import "lib" as l %}{{ l.m${i}() }}`,
            ]),
          ),
        }),
      (ws) => ws.codeLenses("lib.peb"),
    ],
    [
      "code lenses for a template that many templates extend",
      (n) => workspace({ "base.peb": "{% block b %}{% endblock %}", ...children(n) }),
      (ws) => ws.codeLenses("base.peb"),
    ],
    [
      "references to a block that many templates override",
      (n) => workspace({ "base.peb": "{% block b %}{% endblock %}", ...children(n) }),
      (ws) => ws.references("base.peb", "b %}"),
    ],
  ]
  for (const [name, build, request] of cases) {
    test(`${name}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const small = build(100)
      const large = build(1000)
      const { ratio, summary } = await growth(
        name,
        () => request(small),
        () => request(large),
      )
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)

    // On a real disk each of these reads a file or looks for one, which processor time does not
    // show, so the number of them must grow no faster than the input.
    test(`${name}: 10 times the input asks for templates at most 10 times as often`, async () => {
      const counts = async (ws: ReturnType<typeof workspace>) => {
        ws.calls.resolve = 0
        ws.calls.analysisOf = 0
        await request(ws)
        return { ...ws.calls }
      }
      const small = await counts(build(100))
      const large = await counts(build(1000))
      expect(large.resolve).toBeLessThanOrEqual(10 * Math.max(small.resolve, 1))
      expect(large.analysisOf).toBeLessThanOrEqual(10 * Math.max(small.analysisOf, 1))
    })
  }
})
