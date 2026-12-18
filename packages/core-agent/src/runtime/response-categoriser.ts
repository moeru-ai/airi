import type { Element, Root } from 'hast'
import type { Position } from 'unist'

import rehypeParse from 'rehype-parse'

import { unified } from 'unified'
import { visit } from 'unist-util-visit'

export type ResponseCategory = 'speech' | 'reasoning' | 'unknown'

export interface CategorizedSegment {
  category: ResponseCategory
  content: string
  startIndex: number
  endIndex: number
  raw: string // Original tagged content including tags
  tagName: string // The actual tag name found (e.g., "think", "thought", "reasoning")
}

export interface CategorizedResponse {
  segments: CategorizedSegment[]
  speech: string // Combined speech content (everything outside tags)
  reasoning: string // Combined reasoning/thought content
  raw: string // Original full response
}

/**
 * Maps tag names to categories
 * All tags are treated as reasoning (filtered from TTS)
 */
function mapTagNameToCategory(_tagName: string): ResponseCategory {
  // All tags are reasoning - no need to distinguish tag names
  return 'reasoning'
}

export interface VisibleSpecialMarker {
  offset: number
  text: string
}

const HTML_VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const FOREIGN_ROOT_ELEMENTS = new Set(['svg', 'math'])

interface VerboseElementPositionData {
  position?: {
    opening?: Position
    closing?: Position
    properties?: Record<string, Position | undefined>
  }
}

interface ParsedResponseState {
  categorized: CategorizedResponse
  openReasoningStart: number | null
  openReasoningContent: string
  pendingTagStart: number | null
  pendingLtOffset: number | null
}

/**
 * Uses parse5 verbose location metadata (`endTag`) to check for an explicit closing tag.
 * Elements auto-closed at EOF or matched inside attributes or comments return false.
 */
function hasOwnClosingTag(node: Element): boolean {
  const data = node.data as VerboseElementPositionData | undefined
  return Boolean(data?.position?.closing)
}

/**
 * Recognizes self-closing foreign-content roots (`<svg/>`, `<math/>`).
 * Ignores trailing slashes inside unquoted attribute values (for example `<svg data-url=https://a/>`).
 */
function isSelfClosingForeignElement(source: string, node: Element): boolean {
  if (!FOREIGN_ROOT_ELEMENTS.has(node.tagName.toLowerCase()) || node.children.length > 0)
    return false

  const data = node.data as VerboseElementPositionData | undefined
  const openingEnd = data?.position?.opening?.end?.offset
  const nodeEnd = node.position?.end?.offset
  if (typeof openingEnd !== 'number' || typeof nodeEnd !== 'number' || openingEnd !== nodeEnd || openingEnd < 2)
    return false

  const slashOffset = openingEnd - 2
  if (source[slashOffset] !== '/' || source[slashOffset + 1] !== '>')
    return false

  const properties = data?.position?.properties
  if (!properties)
    return true

  return !Object.values(properties).some((propPos) => {
    const start = propPos?.start?.offset
    const end = propPos?.end?.offset
    return typeof start === 'number' && typeof end === 'number' && slashOffset >= start && slashOffset < end
  })
}

function findOpeningTagEnd(source: string, start: number, end: number): number {
  if (source[start + 1] === '/') {
    const closeIdx = source.indexOf('>', start + 2)
    return closeIdx === -1 || closeIdx >= end ? -1 : closeIdx + 1
  }

  let quote: '"' | '\'' | null = null
  let expectAttrValue = false
  for (let i = start + 1; i < end; i++) {
    const ch = source[i]
    if (quote) {
      if (ch === quote)
        quote = null
      continue
    }
    if (ch === '>')
      return i + 1
    if (expectAttrValue) {
      if (ch === '"' || ch === '\'') {
        quote = ch
        expectAttrValue = false
      }
      else if (!/\s/.test(ch)) {
        expectAttrValue = false
      }
    }
    else if (ch === '=') {
      expectAttrValue = true
    }
  }
  return -1
}

function isClosedHtmlComment(rawComment: string): boolean {
  if (rawComment.startsWith('<!--'))
    return rawComment === '<!-->' || rawComment === '<!--->' || (rawComment.length >= 7 && rawComment.endsWith('-->'))
  return rawComment.endsWith('>')
}

/**
 * Scans the tail after the last completed top-level node for an incomplete tag or comment delimiter.
 * Also detects a bare trailing `<` whose role is still ambiguous.
 */
function findTrailingIncompleteTag(source: string, fromOffset: number): { start: number, isBareLt: boolean } | null {
  for (let i = fromOffset; i < source.length; i++) {
    if (source[i] !== '<')
      continue

    if (i === source.length - 1)
      return { start: i, isBareLt: true }

    if (!/[a-z/!]/i.test(source[i + 1]))
      continue

    if (source.startsWith('<!--', i)) {
      const closeIdx = source.indexOf('-->', i + 4)
      if (closeIdx === -1)
        return { start: i, isBareLt: false }
      i = closeIdx + 2
      continue
    }

    const tagEnd = findOpeningTagEnd(source, i, source.length)
    if (tagEnd === -1)
      return { start: i, isBareLt: false }
    i = tagEnd - 1
  }
  return null
}

/**
 * Converts a position (offset or line/column) to a character offset in the string
 */
function getOffsetFromPosition(text: string, position: Position['start']): number {
  if (!position)
    return -1
  if (typeof position.offset === 'number')
    return position.offset
  if (typeof position.line !== 'number' || typeof position.column !== 'number')
    return -1

  const lines = text.split('\n')
  let offset = 0

  // Sum up lengths of all lines before the target line
  for (let i = 0; i < position.line - 1 && i < lines.length; i++) {
    offset += lines[i].length + 1 // +1 for the newline character
  }

  // Add the column offset (subtract 1 because columns are 1-indexed)
  offset += position.column - 1

  return offset
}

/**
 * Extracts text content from an element node
 */
function extractTextContent(node: Element): string {
  const textParts: string[] = []

  if (node.children) {
    for (const child of node.children) {
      if (child.type === 'text') {
        textParts.push(child.value)
      }
      else if (child.type === 'element') {
        textParts.push(extractTextContent(child))
      }
    }
  }

  return textParts.join('')
}

function buildCategorizedResponse(
  response: string,
  segments: CategorizedSegment[],
  openReasoning?: { start: number, content: string },
  visibleSpecials: readonly VisibleSpecialMarker[] = [],
): CategorizedResponse {
  const speechEnd = openReasoning ? Math.min(openReasoning.start, response.length) : response.length
  const visibleSegments = openReasoning
    ? segments.filter(segment => segment.endIndex <= speechEnd)
    : segments

  let specialIndex = 0
  const sliceWithSpecials = (from: number, to: number): string => {
    let part = ''
    let cursor = from
    while (specialIndex < visibleSpecials.length && visibleSpecials[specialIndex]!.offset <= to) {
      const marker = visibleSpecials[specialIndex]!
      specialIndex++
      if (marker.offset < from)
        continue
      if (marker.offset > cursor) {
        part += response.slice(cursor, marker.offset)
        cursor = marker.offset
      }
      part += marker.text
    }
    if (cursor < to)
      part += response.slice(cursor, to)
    return part
  }

  if (visibleSegments.length === 0 && !openReasoning) {
    // No tags found, treat everything as speech
    return {
      segments: [],
      speech: sliceWithSpecials(0, response.length),
      reasoning: '',
      raw: response,
    }
  }

  // Sort segments by position
  visibleSegments.sort((a, b) => a.startIndex - b.startIndex)

  // Extract speech content (everything outside tags)
  const speechParts: string[] = []
  let lastEnd = 0

  for (const segment of visibleSegments) {
    // Add text (and visible markers) before this segment
    if (segment.startIndex >= lastEnd) {
      const text = sliceWithSpecials(lastEnd, segment.startIndex).trim()
      if (text) {
        speechParts.push(text)
      }
    }
    lastEnd = Math.max(lastEnd, segment.endIndex)
  }

  // Add remaining text (and visible markers) after last segment up to any excluded unclosed reasoning span
  if (lastEnd <= speechEnd) {
    const text = sliceWithSpecials(lastEnd, speechEnd).trim()
    if (text) {
      speechParts.push(text)
    }
  }

  // Extract reasoning content
  const reasoningParts = visibleSegments
    .filter(s => s.category === 'reasoning')
    .map(s => s.content)
  if (openReasoning?.content)
    reasoningParts.push(openReasoning.content)
  const reasoning = reasoningParts.join('\n\n')

  const speech = speechParts.join(' ').trim()

  return {
    segments: visibleSegments,
    speech: speech || '',
    reasoning,
    raw: response,
  }
}

/**
 * Parses the response once with HTML5 rehype to produce both complete reasoning segments
 * and any currently-open reasoning element, unclosed comment, or incomplete trailing tag.
 */
function parseResponseState(response: string, excludeUnclosed = false): ParsedResponseState {
  if (!response) {
    return {
      categorized: { segments: [], speech: '', reasoning: '', raw: '' },
      openReasoningStart: null,
      openReasoningContent: '',
      pendingTagStart: null,
      pendingLtOffset: null,
    }
  }

  const segments: CategorizedSegment[] = []
  let openReasoningStart: number | null = null
  let openReasoningContent = ''
  let pendingTagStart: number | null = null
  let pendingLtOffset: number | null = null

  try {
    const tree = unified().use(rehypeParse, { fragment: true, verbose: true }).parse(response) as Root

    visit(tree, 'element', (node: Element) => {
      const position = node.position
      if (!position?.start || !position?.end)
        return

      const startIndex = getOffsetFromPosition(response, position.start)
      const endIndex = getOffsetFromPosition(response, position.end)
      if (startIndex === -1 || endIndex === -1)
        return

      // Only include tags that have their own closing tag in the source (not auto-closed by rehype)
      if (!hasOwnClosingTag(node))
        return

      segments.push({
        category: mapTagNameToCategory(node.tagName),
        content: extractTextContent(node).trim(),
        startIndex,
        endIndex,
        raw: response.slice(startIndex, endIndex),
        tagName: node.tagName,
      })
    })

    let lastTopLevelEnd = 0
    for (const child of tree.children) {
      const start = child.position?.start?.offset
      const end = child.position?.end?.offset
      if (child.type === 'element') {
        if (HTML_VOID_ELEMENTS.has(child.tagName.toLowerCase()) || isSelfClosingForeignElement(response, child)) {
          if (typeof end === 'number')
            lastTopLevelEnd = Math.max(lastTopLevelEnd, end)
          continue
        }
        if (!hasOwnClosingTag(child)) {
          openReasoningStart = typeof start === 'number' ? start : lastTopLevelEnd
          openReasoningContent = extractTextContent(child).trim()
          break
        }
        if (typeof end === 'number')
          lastTopLevelEnd = Math.max(lastTopLevelEnd, end)
      }
      else if (child.type === 'comment') {
        if (typeof start === 'number' && typeof end === 'number') {
          if (!isClosedHtmlComment(response.slice(start, end))) {
            openReasoningStart = start
            break
          }
          lastTopLevelEnd = Math.max(lastTopLevelEnd, end)
        }
      }
    }

    if (openReasoningStart === null) {
      const trailing = findTrailingIncompleteTag(response, lastTopLevelEnd)
      if (trailing) {
        openReasoningStart = trailing.start
        pendingTagStart = trailing.start
        if (trailing.isBareLt)
          pendingLtOffset = trailing.start
      }
    }
  }
  catch (error) {
    console.error('Failed to parse response for tag extraction:', error)
    return {
      categorized: { segments: [], speech: response, reasoning: '', raw: response },
      openReasoningStart: 0,
      openReasoningContent: '',
      pendingTagStart: null,
      pendingLtOffset: null,
    }
  }

  const openReasoning = excludeUnclosed && openReasoningStart !== null && pendingLtOffset === null
    ? { start: openReasoningStart, content: openReasoningContent }
    : undefined

  return {
    categorized: buildCategorizedResponse(response, segments, openReasoning),
    openReasoningStart,
    openReasoningContent,
    pendingTagStart,
    pendingLtOffset,
  }
}

/**
 * Categorizes a model response by dynamically extracting any XML-like tags
 * Works with any tag format the model uses
 */
export function categorizeResponse(
  response: string,
  _providerId?: string,
  options?: { excludeUnclosed?: boolean },
): CategorizedResponse {
  return parseResponseState(response, options?.excludeUnclosed).categorized
}

/**
 * Note: This receives literal text from useLlmmarkerParser (special tokens <|...|> are already extracted).
 * Only XML/HTML tags like <think>, <reasoning> need to be parsed here.
 */
export function createStreamingCategorizer(
  providerId?: string,
  onSegment?: (segment: CategorizedSegment) => void,
) {
  let buffer = ''
  let categorized: CategorizedResponse | null = null
  const emittedSegments = new Set<string>()
  let openReasoningStart: number | null = null
  let pendingTagStart: number | null = null
  let pendingLtOffset: number | null = null
  let heldLtOffset: number | null = null
  let heldTagStartOffset: number | null = null
  let emittedUntil = 0
  const flushedLtOffsets = new Set<number>()

  function buildParseSource(): string {
    if (flushedLtOffsets.size === 0)
      return buffer

    const sorted = [...flushedLtOffsets].sort((a, b) => a - b)
    let result = ''
    let cursor = 0
    for (const offset of sorted) {
      if (offset >= buffer.length || buffer[offset] !== '<')
        continue
      result += `${buffer.slice(cursor, offset)} `
      cursor = offset + 1
    }
    return result + buffer.slice(cursor)
  }

  return {
    consume(chunk: string) {
      buffer += chunk
      const mayAffectTagState = !categorized
        || pendingLtOffset !== null
        || chunk.includes('<')
        || chunk.includes('>')

      if (mayAffectTagState) {
        const parsed = parseResponseState(buildParseSource())
        categorized = parsed.categorized
        openReasoningStart = parsed.openReasoningStart
        pendingTagStart = parsed.pendingTagStart
        pendingLtOffset = parsed.pendingLtOffset
      }

      if (onSegment && categorized && categorized.segments.length > 0) {
        for (const segment of categorized.segments) {
          const key = `${segment.startIndex}:${segment.endIndex}:${segment.tagName}`
          if (buffer.length >= segment.endIndex && !emittedSegments.has(key)) {
            emittedSegments.add(key)
            onSegment(segment)
          }
        }
      }
    },
    /**
     * Checks if the current position in the stream is part of speech content
     * Returns true if the text should be sent to TTS
     */
    isSpeechAt(position: number): boolean {
      if (openReasoningStart !== null && position >= openReasoningStart)
        return false

      if (!categorized || categorized.segments.length === 0) {
        // No categorization yet, assume it's speech
        return true
      }

      // Check if position falls within any non-speech segment
      for (const segment of categorized.segments) {
        if (position >= segment.startIndex && position < segment.endIndex) {
          // Position is within a tagged segment (thought/reasoning)
          return false
        }
      }

      // Position is not in any tagged segment, so it's speech
      return true
    },
    /**
     * Filters text to only include speech parts
     * Removes content that falls within thought/reasoning segments
     */
    filterToSpeech(text: string, startPosition: number): string {
      const endPosition = startPosition + text.length
      let rangeStart = startPosition

      // Release a withheld bare `<` once the next chunk arrives.
      if (heldLtOffset !== null && heldLtOffset < startPosition) {
        rangeStart = heldLtOffset
        heldLtOffset = null
      }

      // Release or discard a withheld tag prefix once its tag resolves or advances.
      if (heldTagStartOffset !== null) {
        if (openReasoningStart === null || openReasoningStart > heldTagStartOffset) {
          rangeStart = Math.min(rangeStart, heldTagStartOffset)
          heldTagStartOffset = null
        }
        else if (pendingTagStart === null) {
          // The incomplete tag opened a reasoning element, so discard its withheld prefix.
          heldTagStartOffset = null
        }
      }

      // Never re-emit text before the furthest buffer offset already emitted as speech.
      rangeStart = Math.max(rangeStart, emittedUntil)

      if (pendingLtOffset !== null && pendingLtOffset >= rangeStart && pendingLtOffset < endPosition)
        heldLtOffset = pendingLtOffset
      else if (pendingTagStart !== null && pendingLtOffset === null && pendingTagStart >= rangeStart && pendingTagStart < endPosition)
        heldTagStartOffset = pendingTagStart

      const segments = categorized?.segments ?? []
      if (openReasoningStart !== null && pendingTagStart === null) {
        const closedInChunk = segments.some(segment => segment.endIndex > startPosition && segment.endIndex <= endPosition)
        if (!closedInChunk)
          return ''
      }

      const effectiveEnd = openReasoningStart !== null
        ? Math.min(endPosition, openReasoningStart)
        : endPosition

      if (effectiveEnd <= rangeStart)
        return ''

      const sliceRange = (from: number, to: number) =>
        to <= buffer.length
          ? buffer.slice(from, to)
          : text.slice(Math.max(0, from - startPosition), Math.max(0, to - startPosition))

      const overlappingSegments = segments.filter(
        segment => segment.endIndex > rangeStart && segment.startIndex < effectiveEnd,
      )

      if (overlappingSegments.length === 0) {
        emittedUntil = Math.max(emittedUntil, effectiveEnd)
        return sliceRange(rangeStart, effectiveEnd)
      }

      let filtered = ''
      let currentPos = rangeStart
      for (const segment of overlappingSegments) {
        const segmentStart = Math.max(segment.startIndex, rangeStart)
        const segmentEnd = Math.min(segment.endIndex, effectiveEnd)

        if (segmentStart > currentPos)
          filtered += sliceRange(currentPos, segmentStart)

        // Nested segments must not move the cursor behind an outer segment.
        currentPos = Math.max(currentPos, segmentEnd)
      }

      if (currentPos < effectiveEnd)
        filtered += sliceRange(currentPos, effectiveEnd)

      emittedUntil = Math.max(emittedUntil, effectiveEnd)
      return filtered
    },
    /**
     * Releases any trailing bare `<` withheld while waiting to see whether it starts a tag.
     */
    flush(): string {
      if (heldLtOffset === null)
        return ''
      const from = heldLtOffset
      heldLtOffset = null
      flushedLtOffsets.add(from)
      if (pendingLtOffset === from) {
        pendingLtOffset = null
        if (pendingTagStart === from)
          pendingTagStart = null
        if (openReasoningStart === from)
          openReasoningStart = null
      }
      emittedUntil = Math.max(emittedUntil, buffer.length)
      return buffer.slice(from)
    },
    /**
     * Reports whether the stream is inside an open reasoning tag.
     * Uses the cached HTML5 parse state without modifying the buffer.
     */
    isInsideReasoning(): boolean {
      return openReasoningStart !== null && pendingLtOffset === null
    },
    getCurrentPosition(): number {
      return buffer.length
    },
    end(): CategorizedResponse {
      return categorizeResponse(buffer, providerId)
    },
    /**
     * Produces final categorization from streamed literals and flushed `<` boundaries.
     * Excludes unclosed reasoning spans and restores visible non-sticker special markers.
     */
    finalize(visibleSpecials: readonly VisibleSpecialMarker[] = []): CategorizedResponse {
      const parsed = parseResponseState(buildParseSource(), true)
      const openReasoning = parsed.openReasoningStart !== null && parsed.pendingLtOffset === null
        ? { start: parsed.openReasoningStart, content: parsed.openReasoningContent }
        : undefined
      return buildCategorizedResponse(buffer, parsed.categorized.segments, openReasoning, visibleSpecials)
    },
    getCurrent(): CategorizedResponse | null {
      return categorized
    },
  }
}
