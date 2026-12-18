import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import {
  after,
  completionsAt,
  diagnosticsFor,
  hoverAt,
  label,
  open,
  openUntitled,
  ours,
  sleep,
  validatedDiagnostics,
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

describe("linked editing", () => {
  it("renames the endblock name while the block name is typed", async () => {
    const editorSettings = vscode.workspace.getConfiguration("editor")
    await editorSettings.update("linkedEditing", true, vscode.ConfigurationTarget.Global)
    try {
      const doc = await openUntitled("pebble", "{% block card_body %}x{% endblock card_body %}")
      const editor = vscode.window.activeTextEditor
      assert.ok(editor && editor.document === doc)
      await validatedDiagnostics(doc)
      // Put the cursor inside the name and give VS Code time to ask for the linked ranges.
      const inName = doc.positionAt("{% block c".length)
      editor.selection = new vscode.Selection(inName, inName)
      await sleep(1500)
      await vscode.commands.executeCommand("type", { text: "Z" })
      const text = await waitFor(
        () => doc.getText(),
        (t) => t.includes("endblock cZard_body"),
        5000,
      )
      assert.equal(text, "{% block cZard_body %}x{% endblock cZard_body %}")
    } finally {
      await editorSettings.update("linkedEditing", undefined, vscode.ConfigurationTarget.Global)
    }
  })
})
