import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import {
  after,
  completionsAt,
  diagnosticsFor,
  fileUri,
  hoverAt,
  label,
  open,
  openUntitled,
  ours,
  sleep,
  waitFor,
} from "./helpers"

describe("auto close", () => {
  it("inserts the end tag after typing an opening block tag", async () => {
    const doc = await openUntitled("pebble", "{% if x %")
    const editor = vscode.window.activeTextEditor
    assert.ok(editor && editor.document === doc)
    const end = doc.positionAt(doc.getText().length)
    editor.selection = new vscode.Selection(end, end)
    await editor.edit((b) => b.insert(end, "}"))
    const text = await waitFor(
      () => doc.getText(),
      (t) => t.includes("{% endif %}"),
      5000,
    )
    assert.equal(text, "{% if x %}{% endif %}")
  })
})

describe("quick fixes", () => {
  it("offers to insert the end tag, create the template and declare the filter", async () => {
    const doc = await open("templates/broken.peb")
    const diags = await diagnosticsFor(doc.uri, 3)
    const titles: string[] = []
    for (const d of diags) {
      const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
        "vscode.executeCodeActionProvider",
        doc.uri,
        d.range,
      )
      titles.push(...(actions ?? []).map((a) => a.title))
    }
    assert.ok(titles.includes("Insert {% endif %}"), titles.join(" | "))
    assert.ok(titles.includes("Create template 'missing.peb'"), titles.join(" | "))
    assert.ok(titles.includes("Declare 'nope' as a custom filter in settings"), titles.join(" | "))
  })
})

describe("workspace-aware navigation", () => {
  it("completes inherited block names", async () => {
    const doc = await openUntitled("pebble", '{% extends "base.peb" %}\n{% block ')
    const labels = ours(await completionsAt(doc, after(doc, "{% block "))).map(label)
    assert.deepEqual(labels.sort(), ["content", "footer", "title"])
  })

  it("finds references across the extends chain and renames variables", async () => {
    const child = await open("templates/child.peb")
    const refs = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider",
      child.uri,
      after(child, "{% block cont"),
    )
    const files = new Set((refs ?? []).map((r) => r.uri.path.split("/").pop()))
    assert.ok(files.has("child.peb") && files.has("base.peb"), [...files].join(","))

    const doc = await openUntitled(
      "pebble",
      "{% set total = 1 %}{{ total }}{% for total in xs %}{{ total }}{% endfor %}",
    )
    const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      "vscode.executeDocumentRenameProvider",
      doc.uri,
      after(doc, "{% set tot"),
      "sum",
    )
    assert.equal(edit?.get(doc.uri).length, 2)
  })

  it("shows code lenses, inlay hints and document links", async () => {
    const child = await open("templates/child.peb")
    const lenses = await waitFor(
      () =>
        vscode.commands.executeCommand<vscode.CodeLens[]>(
          "vscode.executeCodeLensProvider",
          child.uri,
          20,
        ),
      () => true,
    )
    const titles = (await lenses)?.map((l) => l.command?.title ?? "") ?? []
    assert.ok(titles.includes("extends base.peb"), titles.join(" | "))
    assert.ok(titles.includes("overrides block in base.peb"), titles.join(" | "))

    const base = await open("templates/base.peb")
    const baseLenses =
      (await vscode.commands.executeCommand<vscode.CodeLens[]>(
        "vscode.executeCodeLensProvider",
        base.uri,
        20,
      )) ?? []
    const baseTitles = baseLenses.map((l) => l.command?.title ?? "")
    assert.ok(baseTitles.includes("1 template extends this template"), baseTitles.join(" | "))
    assert.ok(baseTitles.includes("overridden in 1 template"), baseTitles.join(" | "))

    const hints =
      (await vscode.commands.executeCommand<vscode.InlayHint[]>(
        "vscode.executeInlayHintProvider",
        child.uri,
        new vscode.Range(0, 0, 20, 0),
      )) ?? []
    assert.ok(
      hints.some((h) => h.label === " title"),
      JSON.stringify(hints.map((h) => h.label)),
    )

    const links =
      (await vscode.commands.executeCommand<vscode.DocumentLink[]>(
        "vscode.executeLinkProvider",
        child.uri,
      )) ?? []
    assert.ok(
      links.some((l) => l.target?.path.endsWith("templates/base.peb")),
      "link to base.peb expected",
    )
  })

  it("lists workspace symbols and shows template contents on hover", async () => {
    const child = await open("templates/child.peb")
    const symbols =
      (await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
        "vscode.executeWorkspaceSymbolProvider",
        "footer",
      )) ?? []
    assert.ok(
      symbols.some((s) => s.name === "footer" && s.location.uri.path.endsWith("base.peb")),
      symbols.map((s) => s.name).join(","),
    )
    const hover = await hoverAt(child, after(child, '{% extends "ba'))
    assert.match(hover, /Blocks: `title`, `content`, `footer`/)
  })
})

describe("linked editing", () => {
  let files = 0
  /** Opens `text`, waits until VS Code has the linked ranges at `cursor`, then types `typed`. */
  async function typeLinked(text: string, cursor: string, typed: string): Promise<string> {
    const settings = vscode.workspace.getConfiguration("editor")
    await settings.update("linkedEditing", true, vscode.ConfigurationTarget.Global)
    try {
      // A file on disk: in an untitled document VS Code mirrors the edit whatever the pattern.
      const uri = fileUri(`templates/linked-editing-${++files}.peb`)
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text))
      const doc = await vscode.workspace.openTextDocument(uri)
      const editor = await vscode.window.showTextDocument(doc)
      const at = doc.positionAt(text.indexOf(cursor) + cursor.length)
      editor.selection = new vscode.Selection(at, at)
      let linked: { ranges: vscode.Range[] } | undefined
      for (let i = 0; i < 100 && (linked?.ranges.length ?? 0) < 2; i++) {
        linked = await vscode.commands.executeCommand("_executeLinkedEditingProvider", doc.uri, at)
        if ((linked?.ranges.length ?? 0) < 2) await sleep(100)
      }
      assert.equal(linked?.ranges.length, 2, "the server gave no linked ranges")
      // VS Code fetches the ranges itself after the cursor moves, with a short debounce.
      await sleep(500)
      await vscode.commands.executeCommand("type", { text: typed })
      await sleep(300)
      const typedText = doc.getText()
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
      await vscode.workspace.fs.delete(uri)
      return typedText
    } finally {
      await settings.update("linkedEditing", undefined, vscode.ConfigurationTarget.Global)
    }
  }

  it("renames the endblock name while the block name is typed", async () => {
    const text = await typeLinked(
      "{% block card_body %}\n<p>x</p>\n{% endblock card_body %}\n",
      "{% block c",
      "Z",
    )
    assert.equal(text, "{% block cZard_body %}\n<p>x</p>\n{% endblock cZard_body %}\n")
  })

  it("stops linking when the name is no longer a name", async () => {
    const text = await typeLinked("{% block card %}x{% endblock card %}", "{% block ", "2")
    assert.equal(text, "{% block 2card %}x{% endblock card %}")
  })

  it("links the inside of a name written as a string", async () => {
    const text = await typeLinked('{% block "a" %}x{% endblock "a" %}', '{% block "a', "-b")
    assert.equal(text, '{% block "a-b" %}x{% endblock "a-b" %}')
  })
})
