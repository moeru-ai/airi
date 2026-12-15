/** A piece of the text of a reply: Markdown, or an image that stands on its own line. */
export type TextSegment
  = | { type: 'text', text: string }
    | { type: 'image', src: string, alt: string }

/**
 * A line that holds only a Markdown image of the web, for example `![A cat](https://example.com/cat.jpg)`, with an
 * optional title. An image inside a sentence stays in the text.
 */
const IMAGE_LINE = /^\s*!\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/

/** The fence that opens or closes a code block, whose lines stay text. */
const FENCE = /^\s*(`{3,}|~{3,})/

/**
 * Splits the text of a reply at the images that stand on their own lines. The chat draws those images with the image
 * card of its card table, as it draws every other image, and the text around them as Markdown.
 *
 * @example
 * splitTextImages('Today:\n\n![Ice tube](https://example.com/ice.jpg)\n\nSource: Commons')
 * // => [{ type: 'text', text: 'Today:\n' }, { type: 'image', src: 'https://example.com/ice.jpg', alt: 'Ice tube' }, { type: 'text', text: '\nSource: Commons' }]
 */
export function splitTextImages(text: string): TextSegment[] {
  const segments: TextSegment[] = []
  let lines: string[] = []
  /** The fence of the code block that the line is in. */
  let fence: string | undefined
  const flush = () => {
    const joined = lines.join('\n')
    if (joined.trim())
      segments.push({ type: 'text', text: joined })
    lines = []
  }
  for (const line of text.split('\n')) {
    const marker = FENCE.exec(line)?.[1]
    if (marker && (!fence || marker.startsWith(fence)))
      fence = fence ? undefined : marker[0]!.repeat(3)
    const image = fence || marker ? undefined : IMAGE_LINE.exec(line)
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
