/// <reference path="./types/markdown-it.d.ts" />
import MarkdownIt from "markdown-it"
import {
  analyzeArtList as analyzeArtListCore,
  ART_DIAGNOSTICS,
  markdownBoundaryMap as markdownBoundaryMapCore,
  resolveArtBindings as resolveArtBindingsCore
} from "@elef/work-model"
import type { ArtMarkdownParser, ArtBindings, ArtBoundaryMap, ArtListAnalysis } from "@elef/work-model"

const artMarkdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  typographer: false
})

export const parseArtMarkdown: ArtMarkdownParser = (source) => artMarkdown.parse(source, {})

export function analyzeArtList(source: unknown): ArtListAnalysis | null {
  return analyzeArtListCore(source, parseArtMarkdown)
}

export function markdownBoundaryMap(source: string): ArtBoundaryMap {
  return markdownBoundaryMapCore(source, parseArtMarkdown)
}

export function resolveArtBindings(source: unknown, { idPrefix }: { idPrefix?: string } = {}): ArtBindings {
  return resolveArtBindingsCore(source, {
    ...(idPrefix === undefined ? {} : { idPrefix }),
    parseMarkdown: parseArtMarkdown
  })
}

export { ART_DIAGNOSTICS }
