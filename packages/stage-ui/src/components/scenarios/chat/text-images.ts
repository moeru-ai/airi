import RemarkParse from 'remark-parse'

import { unified } from 'unified'
import { visit } from 'unist-util-visit'

/** A piece of the text of a reply: Markdown, or an image that stands on its own line. */
export type TextSegment
  = | { type: 'text', text: string }
    | { type: 'image', src: string, alt: string }

/**
 * A line that holds only a Markdown image of the web, for example `![A cat](https://example.com/cat.jpg)`, with an
 * optional title. An image inside a sentence stays in the text. Four spaces before it make a code block in Markdown.
 */
const IMAGE_LINE = /^ {0,3}!\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/

const markdown = unified().use(RemarkParse)

/** The lines, counted from 1, of the code blocks and the HTML blocks of a text. Markdown shows an image in them as text. */
function literalLines(text: string): Set<number> {
  const lines = new Set<number>()
  visit(markdown.parse(text), ['code', 'html'], (node) => {
    if (!node.position)
      return
    for (let line = node.position.start.line; line <= node.position.end.line; line++)
      lines.add(line)
  })
  return lines
}

/**
 * Splits the text of a reply at the images that stand on their own lines. The chat draws those images with the image
 * card of its card table, as it draws every other image, and the text around them as Markdown.
 *
 * @example
 * splitTextImages('Today:\n\n![Ice tube](https://example.com/ice.jpg)\n\nSource: Commons')
 * // => [{ type: 'text', text: 'Today:\n' }, { type: 'image', src: 'https://example.com/ice.jpg', alt: 'Ice tube' }, { type: 'text', text: '\nSource: Commons' }]
 */
export function splitTextImages(text: string): TextSegment[] {
  // Most replies hold no image, and they need no parse.
  const literal = text.includes('![') ? literalLines(text) : new Set<number>()
  const segments: TextSegment[] = []
  let lines: string[] = []
  const flush = () => {
    const joined = lines.join('\n')
    if (joined.trim())
      segments.push({ type: 'text', text: joined })
    lines = []
  }
  for (const [index, line] of text.split('\n').entries()) {
    const image = literal.has(index + 1) ? undefined : IMAGE_LINE.exec(line)
    if (!image) {
      lines.push(line)
      continue
    }
    flush()
    segments.push({ type: 'image', src: image[2]!, alt: image[1]!.trim() })
  }
  flush()
  return segments
}
