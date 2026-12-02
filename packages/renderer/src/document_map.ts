import {
  buildEditorMap as buildEditorMapCore,
  buildEditorStructure as buildEditorStructureCore
} from "@elef/work-model"
import type { EditorMap, EditorMapOptions, EditorStructure } from "@elef/work-model"
import { parseArtMarkdown } from "./art_source.js"

export type { EditorMap, EditorStructure, EditorMapOptions } from "@elef/work-model"

export type RendererEditorMapOptions = Omit<EditorMapOptions, "parseArtMarkdown">

export function buildEditorMap(source: unknown, options: RendererEditorMapOptions = {}): EditorMap {
  return buildEditorMapCore(source, { ...options, parseArtMarkdown })
}

export function buildEditorStructure(source: unknown, options: RendererEditorMapOptions = {}): EditorStructure {
  return buildEditorStructureCore(source, { ...options, parseArtMarkdown })
}
