import { pathToFileURL } from "node:url"
import type {
  CodeLens,
  DocumentLink,
  InlayHint,
  Location,
  SymbolInformation,
  WorkspaceEdit,
} from "vscode-languageserver/node"
import { SymbolKind, TextEdit } from "vscode-languageserver/node"
import { TextDocument } from "vscode-languageserver-textdocument"
import {
  type Analysis,
  type BlockInfo,
  documentLinks as coreDocumentLinks,
  inlayHints as coreInlayHints,
  lensAnchors,
  localReferences,
  type MacroInfo,
  macroReferences,
  type Symbol,
  symbolAt,
  type TemplateEntry,
  type TemplateSettings,
} from "../core"
import { toLspRange } from "./convert"
import type { TemplateIndex } from "./templates"

const docFor = (filePath: string, analysis: Analysis) =>
  TextDocument.create(pathToFileURL(filePath).toString(), "pebble", 0, analysis.text)

/** Cross-file references, lenses, links and rename built on the template index. */
export class WorkspaceFeatures {
  constructor(private readonly index: TemplateIndex) {}

  /** Every location referring to the symbol, across the extends chain and importers. */
  async references(
    doc: TextDocument,
    filePath: string | undefined,
    analysis: Analysis,
    symbol: Symbol,
    settings: TemplateSettings,
    customTags: string[],
    forRename = false,
  ): Promise<Location[]> {
    if (symbol.kind === "macro") {
      const byName = await this.macroLocations(
        doc,
        filePath,
        analysis,
        [symbol.name],
        symbol.template,
        settings,
        customTags,
        forRename,
      )
      return byName.get(symbol.name) ?? []
    }
    const out: Location[] = []
    const push = (d: TextDocument, ranges: { start: number; end: number }[]) => {
      for (const r of ranges) out.push({ uri: d.uri, range: toLspRange(d, r) })
    }
    push(doc, localReferences(analysis, symbol, forRename))
    const graph = this.index.graph(settings, customTags)

    if (symbol.kind === "block") {
      for (const parent of await graph.parentChain(filePath, analysis)) {
        push(
          docFor(parent.filePath, parent.analysis),
          localReferences(parent.analysis, symbol, forRename),
        )
      }
      if (filePath) {
        for (const child of await graph.descendantsOf(filePath)) {
          push(
            docFor(child.filePath, child.analysis),
            localReferences(child.analysis, symbol, forRename),
          )
        }
      }
      return dedupe(out)
    }

    return out
  }

  /**
   * References to each of the named macros, as `references` finds them for one, by name. Asking
   * for every macro in a file at once reads each file once instead of once per macro, and each
   * template name once per importer instead of once per import of it.
   */
  private async macroLocations(
    doc: TextDocument,
    filePath: string | undefined,
    analysis: Analysis,
    names: string[],
    template: string | undefined,
    settings: TemplateSettings,
    customTags: string[],
    forRename: boolean,
  ): Promise<Map<string, Location[]>> {
    const out = new Map<string, Location[]>(names.map((n) => [n, []]))
    const wanted = new Set(names)
    const push = (d: TextDocument, byName: Map<string, { start: number; end: number }[]>) => {
      for (const [name, ranges] of byName) {
        const list = out.get(name)
        if (list) for (const r of ranges) list.push({ uri: d.uri, range: toLspRange(d, r) })
      }
    }
    push(doc, macroReferences(analysis, wanted, template, forRename))
    const graph = this.index.graph(settings, customTags)
    const resolve = this.index.resolver(settings)
    // Find the file that defines the macros.
    let definingFile = filePath
    if (template) definingFile = (await resolve(template, filePath)) ?? undefined
    if (!definingFile) return out
    if (definingFile !== filePath) {
      const defining = await this.index.analysisOf(definingFile, customTags)
      if (defining) push(docFor(definingFile, defining), macroReferences(defining, wanted))
    }
    for (const importer of await graph.importersOf(definingFile)) {
      if (importer.filePath === filePath) continue
      const importerDoc = docFor(importer.filePath, importer.analysis)
      // A second import of the same name finds the same places again, which dedupe drops.
      const seen = new Set<string>()
      for (const imp of importer.analysis.model.imports) {
        const name = imp.ref.literalName
        if (!name || seen.has(name)) continue
        seen.add(name)
        if ((await resolve(name, importer.filePath)) !== definingFile) continue
        push(importerDoc, macroReferences(importer.analysis, wanted, name, forRename))
      }
    }
    for (const [name, list] of out) out.set(name, dedupe(list))
    return out
  }

  async rename(
    doc: TextDocument,
    filePath: string | undefined,
    analysis: Analysis,
    symbol: Symbol,
    newName: string,
    settings: TemplateSettings,
    customTags: string[],
  ): Promise<WorkspaceEdit> {
    const locations = await this.references(
      doc,
      filePath,
      analysis,
      symbol,
      settings,
      customTags,
      true,
    )
    const changes: Record<string, TextEdit[]> = {}
    for (const loc of locations) {
      ;(changes[loc.uri] ??= []).push(TextEdit.replace(loc.range, newName))
    }
    return { changes }
  }

  async codeLenses(
    doc: TextDocument,
    filePath: string | undefined,
    analysis: Analysis,
    settings: TemplateSettings,
    customTags: string[],
  ): Promise<CodeLens[]> {
    const out: CodeLens[] = []
    const graph = this.index.graph(settings, customTags)
    const parents = await graph.parentChain(filePath, analysis)
    const descendants = filePath ? await graph.descendantsOf(filePath) : []
    const top = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
    if (descendants.length > 0) {
      out.push({
        range: top,
        command: {
          title: `${descendants.length} template${descendants.length === 1 ? " extends" : "s extend"} this template`,
          command: "pebble.showLocations",
          arguments: [
            doc.uri,
            top.start,
            descendants.map((d) => ({ uri: pathToFileURL(d.filePath).toString(), range: top })),
          ],
        },
      })
    }
    const anchors = lensAnchors(analysis)
    // Everything the anchors look up, gathered once, so a file with many blocks or macros does
    // not search all of them, or read every other template, once per anchor.
    const docs = new Map<string, TextDocument>()
    const docOf = (entry: TemplateEntry) => {
      let d = docs.get(entry.filePath)
      if (!d) {
        d = docFor(entry.filePath, entry.analysis)
        docs.set(entry.filePath, d)
      }
      return d
    }
    const overriddenIn = new Map<string, { parent: TemplateEntry; block: BlockInfo }>()
    for (const parent of parents)
      for (const block of parent.analysis.model.blocks)
        if (!overriddenIn.has(block.name)) overriddenIn.set(block.name, { parent, block })
    const overriddenBy = new Map<string, { child: TemplateEntry; block: BlockInfo }[]>()
    for (const child of descendants) {
      const seen = new Set<string>()
      for (const block of child.analysis.model.blocks) {
        if (seen.has(block.name)) continue
        seen.add(block.name)
        const list = overriddenBy.get(block.name) ?? []
        list.push({ child, block })
        overriddenBy.set(block.name, list)
      }
    }
    const macros = new Map<string, MacroInfo>()
    for (const m of analysis.model.macros) if (!macros.has(m.name)) macros.set(m.name, m)
    const macroNames = [...new Set(anchors.flatMap((a) => (a.kind === "macro" ? [a.name] : [])))]
    const macroRefs =
      macroNames.length > 0
        ? await this.macroLocations(
            doc,
            filePath,
            analysis,
            macroNames,
            undefined,
            settings,
            customTags,
            false,
          )
        : new Map<string, Location[]>()
    for (const anchor of anchors) {
      const range = toLspRange(doc, anchor.range)
      if (anchor.kind === "block") {
        const overridden = overriddenIn.get(anchor.name)
        if (overridden) {
          const { parent, block } = overridden
          const target = docOf(parent)
          out.push({
            range,
            command: {
              title: `overrides block in ${this.index.displayName(parent.filePath, settings)}`,
              command: "pebble.goTo",
              arguments: [target.uri, toLspRange(target, block.nameRange)],
            },
          })
        }
        const overriders = overriddenBy.get(anchor.name) ?? []
        if (overriders.length > 0) {
          out.push({
            range,
            command: {
              title: `overridden in ${overriders.length} template${overriders.length === 1 ? "" : "s"}`,
              command: "pebble.showLocations",
              arguments: [
                doc.uri,
                range.start,
                overriders.map(({ child, block }) => {
                  const t = docOf(child)
                  return { uri: t.uri, range: toLspRange(t, block.nameRange) }
                }),
              ],
            },
          })
        }
      } else if (anchor.kind === "macro") {
        const macro = macros.get(anchor.name)
        const at = macro && doc.positionAt(macro.nameRange.start)
        const usages = (macroRefs.get(anchor.name) ?? []).filter(
          (r) =>
            !(
              r.uri === doc.uri &&
              at &&
              r.range.start.line === at.line &&
              r.range.start.character === at.character
            ),
        )
        out.push({
          range,
          command: {
            title: `${usages.length} usage${usages.length === 1 ? "" : "s"}`,
            command: "pebble.showLocations",
            arguments: [doc.uri, range.start, usages],
          },
        })
      } else if (anchor.kind === "extends" && parents.length > 0) {
        const parent = parents[0]
        out.push({
          range,
          command: {
            title: `extends ${this.index.displayName(parent.filePath, settings)}${parents.length > 1 ? ` (${parents.length} levels)` : ""}`,
            command: "pebble.goTo",
            arguments: [pathToFileURL(parent.filePath).toString(), top],
          },
        })
      }
    }
    return out
  }

  inlayHints(doc: TextDocument, analysis: Analysis, start: number, end: number): InlayHint[] {
    return coreInlayHints(analysis, start, end).map((h) => ({
      position: doc.positionAt(h.offset),
      label: h.label,
      paddingLeft: false,
    }))
  }

  async documentLinks(
    doc: TextDocument,
    filePath: string | undefined,
    analysis: Analysis,
    settings: TemplateSettings,
  ): Promise<DocumentLink[]> {
    const resolve = this.index.resolver(settings)
    const out: DocumentLink[] = []
    for (const link of coreDocumentLinks(analysis)) {
      const target = await resolve(link.templateName, filePath)
      out.push({
        range: toLspRange(doc, link.range),
        target: target ? pathToFileURL(target).toString() : undefined,
        tooltip: target ? "Open template" : "Template not found",
      })
    }
    return out
  }

  async workspaceSymbols(
    query: string,
    settings: TemplateSettings,
    customTags: string[],
  ): Promise<SymbolInformation[]> {
    const q = query.toLowerCase()
    const out: SymbolInformation[] = []
    for (const filePath of await this.index.allFiles(settings)) {
      const analysis = await this.index.analysisOf(filePath, customTags)
      if (!analysis) continue
      const d = docFor(filePath, analysis)
      const container = this.index.displayName(filePath, settings)
      for (const b of analysis.model.blocks) {
        if (b.name.toLowerCase().includes(q))
          out.push({
            name: b.name,
            kind: SymbolKind.Namespace,
            containerName: container,
            location: { uri: d.uri, range: toLspRange(d, b.nameRange) },
          })
      }
      for (const m of analysis.model.macros) {
        if (m.name.toLowerCase().includes(q))
          out.push({
            name: `${m.name}(${m.params.join(", ")})`,
            kind: SymbolKind.Function,
            containerName: container,
            location: { uri: d.uri, range: toLspRange(d, m.nameRange) },
          })
      }
      if (out.length > 500) break
    }
    return out
  }
}

export { symbolAt }

function dedupe(locations: Location[]): Location[] {
  const seen = new Set<string>()
  return locations.filter((l) => {
    const key = `${l.uri}:${l.range.start.line}:${l.range.start.character}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
