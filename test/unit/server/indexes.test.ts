import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { TextDocuments } from "vscode-languageserver/node"
import { TextDocument } from "vscode-languageserver-textdocument"
import { NodeTemplateFileSystem } from "../../../src/server/fs"
import { JvmIndex } from "../../../src/server/jvm"
import { TemplateIndex } from "../../../src/server/templates"

/** A file system on a temporary folder that counts directory listings. */
class CountingFileSystem extends NodeTemplateFileSystem {
  listings = 0
  reads = 0
  override async readDir(dirPath: string) {
    this.listings++
    return super.readDir(dirPath)
  }
  override async readText(filePath: string) {
    this.reads++
    return super.readText(filePath)
  }
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cobble-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const folderUri = (dir: string) => pathToFileURL(dir).href

describe("Java and Kotlin index", () => {
  const classNames = async (jvm: JvmIndex) =>
    (await jvm.getModel(["."])).classNamed("A") ? ["A"] : []

  test("a changed source is parsed again without listing the folders again", async () => {
    const fs = new CountingFileSystem()
    fs.setWorkspaceFolders([folderUri(root)])
    const file = join(root, "A.java")
    writeFileSync(file, "class A { int x; }")
    const jvm = new JvmIndex(fs)
    await jvm.getModel(["."])
    const listed = fs.listings
    writeFileSync(file, "class A { int x; int y; }")
    jvm.invalidate([file])
    const model = await jvm.getModel(["."])
    expect(model.classNamed("A")?.fields.map((f) => f.name)).toEqual(["x", "y"])
    expect(fs.listings).toBe(listed)
  })

  test("a new source is found, so the folders are listed again", async () => {
    const fs = new CountingFileSystem()
    fs.setWorkspaceFolders([folderUri(root)])
    const jvm = new JvmIndex(fs)
    expect(await classNames(jvm)).toEqual([])
    const file = join(root, "A.kt")
    writeFileSync(file, "class A(val x: Int)")
    jvm.invalidate([file])
    expect(await classNames(jvm)).toEqual(["A"])
  })

  test("a deleted source leaves the listing and the model", async () => {
    const fs = new NodeTemplateFileSystem()
    fs.setWorkspaceFolders([folderUri(root)])
    const kept = join(root, "A.java")
    const gone = join(root, "B.kt")
    writeFileSync(kept, "class A {}")
    writeFileSync(gone, "class B")
    const jvm = new JvmIndex(fs)
    expect((await jvm.getModel(["."])).classNamed("B")?.name).toBe("B")
    rmSync(gone)
    jvm.invalidate([gone])
    expect(await jvm.sourceFiles(["."])).toEqual([kept])
    expect((await jvm.getModel(["."])).classNamed("B")).toBeUndefined()
  })

  test("a batch with an edited and a new source finds the new one", async () => {
    const fs = new NodeTemplateFileSystem()
    fs.setWorkspaceFolders([folderUri(root)])
    const known = join(root, "A.java")
    writeFileSync(known, "class A {}")
    const jvm = new JvmIndex(fs)
    await jvm.getModel(["."])
    const added = join(root, "B.java")
    writeFileSync(added, "class B {}")
    jvm.invalidate([known, added])
    expect((await jvm.getModel(["."])).classNamed("B")?.name).toBe("B")
  })

  test("folders with different source roots keep their own models", async () => {
    const fs = new CountingFileSystem()
    fs.setWorkspaceFolders([folderUri(root)])
    mkdirSync(join(root, "a"))
    mkdirSync(join(root, "b"))
    writeFileSync(join(root, "a", "A.java"), "class A {}")
    writeFileSync(join(root, "b", "B.kt"), "class B")
    const jvm = new JvmIndex(fs)
    const a = await jvm.getModel(["a"])
    const b = await jvm.getModel(["b"])
    expect([!!a.classNamed("A"), !!a.classNamed("B")]).toEqual([true, false])
    expect([!!b.classNamed("A"), !!b.classNamed("B")]).toEqual([false, true])
    const listed = fs.listings
    for (let i = 0; i < 3; i++) {
      expect(await jvm.getModel(["a"])).toBe(a)
      expect(await jvm.getModel(["b"])).toBe(b)
    }
    expect(fs.listings).toBe(listed)
  })

  test("a new workspace folder is scanned even before any source changes", async () => {
    const fs = new NodeTemplateFileSystem()
    const jvm = new JvmIndex(fs)
    writeFileSync(join(root, "A.java"), "class A {}")
    expect(await classNames(jvm)).toEqual([])
    fs.setWorkspaceFolders([folderUri(root)])
    expect(await classNames(jvm)).toEqual(["A"])
  })
})

describe("template index", () => {
  const template = '{% mytag "x" %}'
  const codes = (analysis: { syntaxDiagnostics: { code: string }[] } | null) =>
    analysis?.syntaxDiagnostics.map((d) => d.code)

  test("an analysis from disk follows the custom tags it is asked with", async () => {
    const fs = new NodeTemplateFileSystem()
    const file = join(root, "a.peb")
    writeFileSync(file, template)
    const index = new TemplateIndex(fs, new TextDocuments(TextDocument))
    expect(codes(await index.analysisOf(file, []))).toEqual(["E002"])
    expect(codes(await index.analysisOf(file, ["mytag"]))).toEqual([])
    expect(codes(await index.analysisOf(file, []))).toEqual(["E002"])
  })

  test("templates read with different custom tags are each parsed once", async () => {
    const fs = new CountingFileSystem()
    const file = join(root, "c.peb")
    writeFileSync(file, template)
    const index = new TemplateIndex(fs, new TextDocuments(TextDocument))
    await index.analysisOf(file, [])
    await index.analysisOf(file, ["mytag"])
    const reads = fs.reads
    for (let i = 0; i < 3; i++) {
      expect(codes(await index.analysisOf(file, []))).toEqual(["E002"])
      expect(codes(await index.analysisOf(file, ["mytag"]))).toEqual([])
    }
    expect(fs.reads).toBe(reads)
  })

  test("an analysis of an open document follows the custom tags too", async () => {
    const file = join(root, "b.peb")
    const documents = new TextDocuments(TextDocument)
    const doc = TextDocument.create(pathToFileURL(file).href, "pebble", 1, template)
    // TextDocuments keeps its open documents in a private map.
    ;(documents as unknown as { _syncedDocuments: Map<string, TextDocument> })._syncedDocuments.set(
      doc.uri,
      doc,
    )
    const index = new TemplateIndex(new NodeTemplateFileSystem(), documents)
    expect(codes(await index.analysisOf(file, []))).toEqual(["E002"])
    expect(codes(await index.analysisOf(file, ["mytag"]))).toEqual([])
    // A new version of the document is analysed again.
    TextDocument.update(doc, [{ text: "{% mytag2 %}" }], 2)
    expect((await index.analysisOf(file, []))?.syntaxDiagnostics.map((d) => d.message)).toEqual([
      "Unknown tag 'mytag2'",
    ])
  })
})
