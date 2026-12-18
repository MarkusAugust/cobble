import { describe, expect, test } from "bun:test"
import {
  analyze,
  autoCloseTag,
  codeActions,
  completions,
  diagnostics,
  LINKED_NAME_PATTERN,
  LINKED_STRING_NAME_PATTERN,
  linkedEditing,
  linkedEditingRanges,
  TemplateGraph,
} from "../../../src/core"
import { fc } from "../property"
import { cursor, spec } from "./helpers"

describe("auto close", () => {
  const close = (src: string) => {
    const c = cursor(src)
    return autoCloseTag(c.analysis, c.offset)
  }
  test("returns the end tag right after an unclosed block tag", () => {
    expect(close("{% if x %}§")).toBe("{% endif %}")
    expect(close("{%- for i in x -%}§")).toBe("{%- endfor -%}")
    expect(close("{% block a %}§")).toBe("{% endblock %}")
    expect(close("{% macro m() %}§\n")).toBe("{% endmacro %}")
  })
  test("stays quiet when closed, not a block, or elsewhere", () => {
    expect(close("{% if x %}§{% endif %}")).toBeNull()
    expect(close("{% set a = 1 %}§")).toBeNull()
    expect(close("{% include 'x' %}§")).toBeNull()
    expect(close("{% if x %} §")).toBeNull()
    expect(close("{% verbatim %}§")).toBe("{% endverbatim %}")
    expect(close("{% else %}§")).toBeNull()
  })
  test("linked editing pairs block names", () => {
    const c = cursor("{% block con§tent %}x{% endblock content %}")
    expect(linkedEditingRanges(c.analysis, c.offset)).toEqual([
      { start: 9, end: 16 },
      { start: 32, end: 39 },
    ])
    const e = cursor("{% block content %}x{% endblock con§tent %}")
    expect(linkedEditingRanges(e.analysis, e.offset)?.length).toBe(2)
    expect(
      linkedEditingRanges(cursor("{% block content %}x{% endblock %}§").analysis, 10),
    ).toBeNull()
  })
  test("the word pattern for linked editing matches every block name the lexer reads", () => {
    // VS Code's language client builds the pattern with `new RegExp(pattern)`, with no flags, and
    // stops linking as soon as an edited name no longer matches it as a whole.
    const word = new RegExp(`^(?:${LINKED_NAME_PATTERN})$`)
    const lexerName = /^[\p{L}_][\p{L}\p{N}_]*$/u
    for (const name of ["a", "content", "card_body", "b2", "_x", "blokk_æøå", "日本語", "Ωmega"])
      expect(word.test(name)).toBe(true)
    for (const name of ["µx", "ª", "x²", "x٣", "𝒜bc", "a𝒜", "𠀀"])
      expect(word.test(name)).toBe(true)
    for (const name of ["", "2b", "a b", "a\u00a0b", "a-b", "a%}", "{%", "$x", 'a"'])
      expect(word.test(name)).toBe(false)
    // No name the lexer reads may stop the linking.
    for (let cp = 0; cp < 0x30000; cp += cp < 0x3000 ? 1 : 97) {
      const ch = String.fromCodePoint(cp)
      for (const name of [ch, `a${ch}`])
        if (lexerName.test(name)) expect([name, word.test(name)]).toEqual([name, true])
    }
  })
  test("a block name written as a string links only its inside", () => {
    const at = (src: string) => {
      const c = cursor(src)
      const linked = linkedEditing(c.analysis, c.offset)
      return (
        linked && {
          names: linked.ranges.map((r) => c.analysis.text.slice(r.start, r.end)),
          pattern: linked.wordPattern,
        }
      )
    }
    expect(at('{% block "my-bl§ock" %}x{% endblock "my-block" %}')).toEqual({
      names: ["my-block", "my-block"],
      pattern: LINKED_STRING_NAME_PATTERN,
    })
    // Mixed forms keep the quotes and stop linking when the name stops being a plain name.
    expect(at('{% block con§tent %}x{% endblock "content" %}')).toEqual({
      names: ["content", "content"],
      pattern: LINKED_NAME_PATTERN,
    })
    expect(at("{% block con§tent %}x{% endblock content %}")?.pattern).toBe(LINKED_NAME_PATTERN)
    expect(at("{% block 'a§' %}x{% endblock 'a' %}")).toEqual({
      names: ["a", "a"],
      pattern: LINKED_STRING_NAME_PATTERN,
    })
    // A string left open is not a quoted name, so the endblock's quotes are not dropped.
    expect(at('{% block "a§ %}x{% endblock "a" %}')).toBeNull()
    const quoted = new RegExp(`^(?:${LINKED_STRING_NAME_PATTERN})$`)
    for (const name of ["my-block", "a b", "", "æ%}"]) expect(quoted.test(name)).toBe(true)
    for (const name of ['a"b', "a'b", "a\nb"]) expect(quoted.test(name)).toBe(false)
  })
})

describe("code actions", () => {
  const actionsFor = (text: string) => {
    const a = analyze(text)
    return codeActions(a, diagnostics(a, spec, { templateExists: () => false }))
  }
  test("inserts a missing end tag with indentation", () => {
    const text = "<div>\n  {% if x %}\n    hi\n"
    const [action] = actionsFor(text)
    expect(action.kind).toBe("edit")
    if (action.kind !== "edit") return
    expect(action.title).toBe("Insert {% endif %}")
    const edit = action.edits[0]
    const result = text.slice(0, edit.start) + edit.newText + text.slice(edit.end)
    expect(result).toBe("<div>\n  {% if x %}\n    hi\n  {% endif %}\n")
    const inline = actionsFor("x {% for i in x %}{{ i }}")
    expect(inline[0].kind === "edit" && inline[0].edits[0].newText).toBe("{% endfor %}")
  })
  test("each of several unclosed tags and wrong endblock names gets its own fix", () => {
    const fixes = (text: string) =>
      actionsFor(text).map((x) =>
        x.kind === "edit"
          ? `${x.diagnostic.code} ${x.title} ${x.edits.map((e) => `${e.start}-${e.end} ${JSON.stringify(e.newText)}`)}`
          : `${x.diagnostic.code} ${x.title}`,
      )
    expect(
      fixes(
        "{% block a %}{% endblock b %}\r\n\t {% for x in xs %}\r\n<p>{% if x %}{% block c %}x{% endblock d %}",
      ),
    ).toEqual([
      `E004 Rename to 'endblock a' 25-26 "a"`,
      `E004 Rename to 'endblock c' 91-92 "c"`,
      `E005 Insert {% endif %} 95-95 "{% endif %}"`,
      `E005 Insert {% endfor %} 95-95 "\\r\\n\\t {% endfor %}\\r\\n"`,
    ])
    expect(fixes("a\r  {% macro m() %}\r{% filter upper %}")).toEqual([
      `E005 Insert {% endfilter %} 38-38 "\\r{% endfilter %}\\r"`,
      `E005 Insert {% endmacro %} 38-38 "\\r  {% endmacro %}\\r"`,
    ])
  })
  test("a missing end tag is inserted with the file's own line breaks", () => {
    const apply = (text: string) => {
      const [action] = actionsFor(text)
      if (action?.kind !== "edit") throw new Error("no edit")
      const edit = action.edits[0]
      return text.slice(0, edit.start) + edit.newText + text.slice(edit.end)
    }
    expect(apply("<div>\r\n  {% if x %}\r\n    hi\r\n")).toBe(
      "<div>\r\n  {% if x %}\r\n    hi\r\n  {% endif %}\r\n",
    )
    expect(apply("{% if x %}\r\n  hi")).toBe("{% if x %}\r\n  hi\r\n{% endif %}\r\n")
    expect(apply("<a>\r  {% if x %}\r    hi")).toBe("<a>\r  {% if x %}\r    hi\r  {% endif %}\r")
    expect(apply("{% if x %}\r  hi\r")).toBe("{% if x %}\r  hi\r{% endif %}\r")
    expect(apply("{% if x %}")).toBe("{% if x %}\n{% endif %}\n")
    // Random lines of a CRLF file: the fix adds no bare \n.
    const line = fc.constantFrom("hi", "  {{ x }}", "<p>", "  ", "{# c #}")
    fc.assert(
      fc.property(fc.array(line, { maxLength: 4 }), fc.boolean(), (lines, trailing) => {
        const text = `{% if a %}\r\n${lines.join("\r\n")}${trailing ? "\r\n" : ""}`
        expect(apply(text).replace(/\r\n/g, "")).not.toContain("\n")
      }),
    )
  })
  test("fixes endblock names, offers to create templates and declare custom entries", () => {
    const rename = actionsFor("{% block a %}{% endblock b %}")
    expect(rename[0].kind === "edit" && rename[0].edits[0]).toMatchObject({
      start: 25,
      end: 26,
      newText: "a",
    })
    const create = actionsFor('{% include "menu.peb" %}')
    expect(create[0]).toMatchObject({ kind: "createFile", templateName: "menu.peb" })
    const custom = actionsFor("{{ x | money }}{{ y is adult }}{% mytag %}")
    expect(
      custom.map((a) => (a.kind === "addCustom" ? `${a.entryKind}:${a.name}` : a.kind)),
    ).toEqual(["tag:mytag", "filter:money", "test:adult"])
  })
})

describe("template graph", () => {
  const files: Record<string, string> = {
    "/t/base.peb": "{% block title %}{% endblock %}{% block content %}{% endblock %}",
    "/t/layout.peb":
      '{% extends "base.peb" %}{% block content %}{% block inner %}{% endblock %}{% endblock %}',
    "/t/page.peb":
      '{% extends "layout.peb" %}{% import "macros.peb" as m %}{% block inner %}{% endblock %}',
    "/t/other.peb": '{% include "page.peb" %}',
    "/t/macros.peb": "{% macro a() %}{% endmacro %}",
    "/t/loop.peb": '{% extends "loop.peb" %}',
  }
  const graph = new TemplateGraph(
    async (name) => (files[`/t/${name}`] ? `/t/${name}` : null),
    async (p) => (files[p] ? analyze(files[p]) : null),
    async () => Object.keys(files),
  )
  test("parent chain and inherited blocks", async () => {
    const chain = await graph.parentChain("/t/page.peb", analyze(files["/t/page.peb"]))
    expect(chain.map((c) => `${c.depth}:${c.filePath}`)).toEqual([
      "1:/t/layout.peb",
      "2:/t/base.peb",
    ])
    const blocks = await graph.inheritedBlocks("/t/page.peb", analyze(files["/t/page.peb"]))
    expect(blocks.map((b) => `${b.name}<${b.from.filePath}`)).toEqual([
      "content</t/layout.peb",
      "inner</t/layout.peb",
      "title</t/base.peb",
    ])
    expect(await graph.parentChain("/t/loop.peb", analyze(files["/t/loop.peb"]))).toEqual([])
  })
  test("children, descendants and importers", async () => {
    expect((await graph.childrenOf("/t/base.peb")).map((e) => e.filePath)).toEqual([
      "/t/layout.peb",
    ])
    expect((await graph.descendantsOf("/t/base.peb")).map((e) => e.filePath)).toEqual([
      "/t/layout.peb",
      "/t/page.peb",
    ])
    expect((await graph.importersOf("/t/macros.peb")).map((e) => e.filePath)).toEqual([
      "/t/page.peb",
    ])
    expect((await graph.importersOf("/t/page.peb")).map((e) => e.filePath)).toEqual([
      "/t/other.peb",
    ])
  })
  test("inherited blocks feed completion", async () => {
    const c = cursor('{% extends "layout.peb" %}{% block title %}{% endblock %}{% block §')
    const inherited = (await graph.inheritedBlocks("/t/x.peb", c.analysis)).map((b) => ({
      name: b.name,
      from: b.from.filePath,
    }))
    const items = completions(c.analysis, c.offset, spec, { inheritedBlocks: inherited })
    expect(items.map((i) => `${i.label}:${i.sortText}`)).toEqual([
      "content:0_content",
      "inner:0_inner",
      "title:1_title",
    ])
  })
})

describe("references", () => {
  const { documentLinks, inlayHints, lensAnchors, localReferences, symbolAt } =
    require("../../../src/core") as typeof import("../../../src/core")
  const refs = (src: string) => {
    const c = cursor(src)
    const s = symbolAt(c.analysis, c.offset)
    return s
      ? {
          symbol: s,
          ranges: localReferences(c.analysis, s).map(
            (r) => c.text.slice(r.start, r.end) + "@" + r.start,
          ),
        }
      : null
  }
  test("blocks: names, end names and block() calls", () => {
    const r = refs(
      '{% block a %}{% endblock a %}{{ block("a") }}{% block b %}{% endblock %}{% block a§ %}{% endblock %}',
    )
    expect(r?.symbol.kind).toBe("block")
    expect(r?.ranges).toEqual(["a@9", "a@25", "a@39", "a@81"])
  })
  test("macros: local definitions and calls", () => {
    const r = refs("{% macro m(a) %}{{ a }}{% endmacro %}{{ m(1) }}{{ x.m() }}{{ m§(2) }}")
    expect(r?.symbol).toMatchObject({ kind: "macro", name: "m" })
    expect(r?.ranges).toEqual(["m@9", "m@40", "m@61"])
  })
  test("imported macros through from and namespace", () => {
    const src =
      '{% import "f.peb" as forms %}{% from "f.peb" import input as field, other %}{{ forms.input() }}{{ field() }}{{ other() }}{{ forms.inp§ut() }}'
    const r = refs(src)
    expect(r?.symbol).toMatchObject({
      kind: "macro",
      name: "input",
      template: "f.peb",
      alias: "forms",
    })
    expect(r?.ranges?.map((x) => x.split("@")[0])).toEqual(["input", "input", "field", "input"])
    const viaField = refs('{% from "f.peb" import input as field %}{{ fie§ld() }}')
    expect(viaField?.symbol).toMatchObject({
      kind: "macro",
      name: "input",
      template: "f.peb",
      alias: "field",
    })
  })
  test("variables respect scope", () => {
    const r = refs("{% set x = 1 %}{{ x }}{% for x in xs %}{{ x§ }}{% endfor %}{{ x }}")
    expect(r?.symbol).toMatchObject({ kind: "variable", name: "x" })
    expect(r?.ranges).toEqual(["x@29", "x@42"])
    const setVar = refs("{% set x§ = 1 %}{{ x }}{% for x in xs %}{{ x }}{% endfor %}{{ x }}")
    expect(setVar?.ranges).toEqual(["x@7", "x@18", "x@61"])
    expect(refs("{{ loo§p }}")).toBeNull()
    expect(refs("{{ unknown§ }}")).toBeNull()
    const param = refs("{% macro m(a§, b) %}{{ a }}{% endmacro %}")
    expect(param?.ranges).toEqual(["a@11", "a@22"])
  })
  test("lens anchors, inlay hints and document links", () => {
    const text =
      '{% extends "b.peb" %}{% block a %}{% endblock %}{% block c %}{% endblock c %}{% macro m() %}{% endmacro %}{% include "x.peb" %}'
    const a = analyze(text)
    expect(lensAnchors(a).map((l) => l.kind + ":" + ("name" in l ? l.name : l.template))).toEqual([
      "extends:b.peb",
      "block:a",
      "block:c",
      "macro:m",
    ])
    const hints = inlayHints(a, 0, text.length)
    expect(hints).toEqual([
      { offset: text.indexOf("endblock %}") + "endblock".length, label: " a" },
    ])
    expect(documentLinks(a).map((l) => `${l.templateName}@${l.range.start}`)).toEqual([
      "b.peb@12",
      "x.peb@118",
    ])
  })
})

describe("semantic tokens", () => {
  const { semanticTokens } = require("../../../src/core") as typeof import("../../../src/core")
  test("classifies definitions, uses, macros and built-ins", () => {
    const text =
      '{% import "f.peb" as forms %}{% macro m(p) %}{{ p | upper | money }}{% endmacro %}{% for i in items %}{{ i }} {{ loop.index }} {{ unknown }} {{ m(1) }} {{ max(1) }} {{ forms.input() }} {{ request }}{% endfor %}'
    const a = analyze(text)
    const tokens = semanticTokens(a, spec).map(
      (t) =>
        `${text.slice(t.start, t.start + t.length)}:${t.type}${t.modifiers.length ? `[${t.modifiers.join(",")}]` : ""}`,
    )
    expect(tokens).toEqual([
      "forms:variable[declaration,readonly]",
      "m:macro[declaration]",
      "p:parameter[declaration]",
      "p:parameter",
      "upper:function[defaultLibrary]",
      "money:function",
      "i:variable[declaration]",
      "i:variable",
      "loop:variable[readonly]",
      "index:property[readonly]",
      "m:macro",
      "max:function[defaultLibrary]",
      "forms:variable[readonly]",
      "input:macro",
      "request:variable[readonly]",
    ])
  })
})

describe("typed completion and hover", () => {
  const core = require("../../../src/core") as typeof import("../../../src/core")
  const t = (raw: string): import("../../../src/core").TypeInfo => core.parseType(raw)
  const props: Record<string, { name: string; type: string }[]> = {
    User: [
      { name: "name", type: "String" },
      { name: "address", type: "Address" },
      { name: "orders", type: "List<Order>" },
    ],
    Address: [{ name: "city", type: "String" }],
    Order: [{ name: "total", type: "BigDecimal" }],
  }
  const provider: import("../../../src/core").TypeProvider = {
    externalVariable: (name) =>
      name === "user"
        ? {
            type: t("User"),
            detail: "model attribute added in UserController.detail",
            filePath: "/j/UserController.java",
            offset: 10,
          }
        : name === "orders"
          ? { type: t("List<Order>"), detail: "x" }
          : undefined,
    externalVariableNames: () => ["user", "orders"],
    propertiesOf: (type) =>
      (props[type.name] ?? []).map((p) => ({
        name: p.name,
        type: t(p.type),
        detail: `getter in ${type.name} (${type.name}.java)`,
        filePath: `/j/${type.name}.java`,
        offset: 5,
      })),
    elementType: (type) => (["List", "Set"].includes(type.name) ? type.args[0] : undefined),
  }
  const labels = (src: string) => {
    const c = cursor(src)
    return core
      .completions(c.analysis, c.offset, spec, { types: provider })
      .map((i) => `${i.label}${i.detail ? `:${i.detail}` : ""}`)
  }
  test("external variables and nested properties", () => {
    expect(labels("{{ §").filter((l) => l.startsWith("user") || l.startsWith("orders"))).toEqual([
      "user:User",
      "orders:List<Order>",
    ])
    expect(labels("{{ user.§")).toEqual(["name:String", "address:Address", "orders:List<Order>"])
    expect(labels("{{ user.address.§")).toEqual(["city:String"])
    expect(labels("{{ user.nope.§")).toEqual([])
  })
  test("loop variables and set variables get element and expression types", () => {
    expect(labels("{% for o in user.orders %}{{ o.§")).toEqual(["total:BigDecimal"])
    expect(labels("{% for o in orders | sort %}{{ o.§")).toEqual(["total:BigDecimal"])
    expect(labels("{% set a = user.address %}{{ a.§")).toEqual(["city:String"])
    expect(labels("{{ (user.orders | first).§")).toEqual([])
    expect(labels("{% for o in orders %}{% endfor %}{{ o.§")).toEqual([])
  })
  test("typeOfExpression handles calls, subscripts and filters", () => {
    const type = (src: string) => {
      const c = cursor(`{{ ${src} }}§`)
      const print = c.analysis.ast.body[0]
      return print.type === "Print" && print.expr
        ? core.typeOfExpression(print.expr, c.analysis, provider)?.raw
        : undefined
    }
    expect(type("user.getName()")).toBe("String")
    expect(type("user.orders[0]")).toBe("Order")
    expect(type("user.orders | first")).toBe("Order")
    expect(type("user.name | upper")).toBe("String")
    expect(type("user.orders | length")).toBe("Integer")
    expect(type("unknown")).toBeUndefined()
  })
})
