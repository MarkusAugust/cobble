import { describe, expect, test } from "bun:test"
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
  // A name without a suffix finds the `.peb` file, as the template settings would.
  const resolve = async (name: string) =>
    [`/w/${name}`, `/w/${name}.peb`].find((p) => analyses.has(p)) ?? null
  const index = {
    graph: () =>
      new TemplateGraph(
        resolve,
        async (p) => analyses.get(p) ?? null,
        async () => [...analyses.keys()],
      ),
    resolver: () => resolve,
    analysisOf: async (p: string) => analyses.get(p) ?? null,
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
    analyses,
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

describe("workspace feature time growth", () => {
  const cases: [string, (n: number) => () => Promise<unknown>, number][] = [
    [
      "code lenses for many macros",
      (n) => {
        const ws = workspace({
          "main.peb": Array.from(
            { length: n },
            (_, i) => `{% macro m${i}(a) %}{{ a }}{% endmacro %}{{ m${i}(1) }}\n`,
          ).join(""),
        })
        return () => ws.codeLenses("main.peb")
      },
      100,
    ],
    [
      "references to a macro from a file that imports its template many times",
      (n) => {
        const ws = workspace({
          "lib.peb": "{% macro m() %}{% endmacro %}",
          "main.peb": '{% from "lib.peb" import m %}{{ m() }}',
          "importer.peb": Array.from(
            { length: n },
            (_, i) => `{% import "lib.peb" as t${i} %}{% from "lib" import m %}{{ t${i}.m() }}\n`,
          ).join(""),
        })
        return () => ws.references("main.peb", "m %}")
      },
      100,
    ],
  ]
  for (const [name, build, n] of cases) {
    test(`${name}: 10 times the input takes at most ${MAX_RATIO} times as long`, async () => {
      const { ratio, summary } = await growth(name, build(n), build(n * 10))
      expect(ratio < MAX_RATIO ? "linear" : summary).toBe("linear")
    }, 30_000)
  }
})
