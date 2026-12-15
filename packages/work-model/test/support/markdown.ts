import { createRequire } from "node:module"
import {
  analyzeArtList as analyzeArtListCore,
  buildEditorMap as buildEditorMapCore,
  buildEditorStructure as buildEditorStructureCore,
  markdownBoundaryMap as markdownBoundaryMapCore,
  resolveArtBindings as resolveArtBindingsCore
} from "../../src/index.js"
import type {
  ArtBindings,
  ArtBoundaryMap,
  ArtListAnalysis,
  ArtMarkdownParser,
  ArtMarkdownToken,
  EditorMap,
  EditorMapOptions,
  EditorStructure
} from "../../src/index.js"

const MarkdownIt = createRequire(`${process.cwd()}/package.json`)("markdown-it") as new (options: {
  html: boolean
  linkify: boolean
  breaks: boolean
  typographer: boolean
}) => { parse(source: string, env: unknown): ArtMarkdownToken[] }
const parser = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false })
const parseMarkdown: ArtMarkdownParser = (source) => parser.parse(source, {})

type TestEditorOptions = Omit<EditorMapOptions, "parseArtMarkdown">

export const buildEditorMap = (source: unknown, options: TestEditorOptions = {}): EditorMap =>
  buildEditorMapCore(source, { ...options, parseArtMarkdown: parseMarkdown })

export const buildEditorStructure = (source: unknown, options: TestEditorOptions = {}): EditorStructure =>
  buildEditorStructureCore(source, { ...options, parseArtMarkdown: parseMarkdown })

export const analyzeArtList = (source: unknown): ArtListAnalysis | null =>
  analyzeArtListCore(source, parseMarkdown)

export const markdownBoundaryMap = (source: string): ArtBoundaryMap =>
  markdownBoundaryMapCore(source, parseMarkdown)

export const resolveArtBindings = (source: unknown, options: { idPrefix?: string } = {}): ArtBindings =>
  resolveArtBindingsCore(source, { ...options, parseMarkdown })
