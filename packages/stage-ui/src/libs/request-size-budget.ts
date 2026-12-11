import type { Conversation, Turn } from '@proj-airi/core-agent'

/** Encodes an image data URL smaller, at the same pixel size, so coordinates that the model reads stay valid. */
export type EncodeImageSmaller = (dataUrl: string) => Promise<string>

export interface RequestSizeBudget {
  /** The largest request body that the service accepts, in bytes. */
  maxBytes: number
  /** Bytes of the request that this conversation projects to, as the request runtime measures them. */
  measure: (conversation: Conversation) => number
  encode: EncodeImageSmaller
}

/** The text that takes the place of an image when the request is still too large after encoding. */
export const LEFT_OUT_IMAGE_TEXT = '[An earlier image was left out to keep the request under the size limit of the service.]'

// Encoding a small image saves little and costs a decode, so only larger inline images are encoded.
const ENCODE_MIN_BYTES = 256 * 1024

interface ImageSegment { type: 'image', url: string, detail?: 'auto' | 'low' | 'high' }
type ImageVisitor = (image: ImageSegment) => ImageSegment | { type: 'text', text: string }

function isInlineImage(segment: { type: string }): segment is ImageSegment {
  return segment.type === 'image' && 'url' in segment && typeof segment.url === 'string' && segment.url.startsWith('data:image/')
}

/**
 * Applies a visitor to every inline image of a conversation, oldest first, in user turns and in tool results.
 * A round whose image changed drops its native provider messages. The round then projects from its own content
 * and tool results, which hold the changed image. Native messages would replay the old one.
 */
function mapImages(conversation: Conversation, visit: ImageVisitor): Conversation {
  const mapSegments = <Segment extends { type: string }>(segments: Segment[]) => {
    let changed = false
    const next = segments.map((segment) => {
      if (!isInlineImage(segment))
        return segment
      const result = visit(segment)
      changed ||= result !== segment
      return result
    })
    return { next: next as Segment[], changed }
  }

  const turns = conversation.turns.map((turn): Turn => {
    if (turn.type === 'user')
      return { ...turn, content: mapSegments(turn.content).next }
    if (turn.type !== 'assistant')
      return turn
    return {
      ...turn,
      rounds: turn.rounds.map((round) => {
        let changed = false
        const toolInvocations = round.toolInvocations.map((invocation) => {
          if (invocation.execution.status !== 'succeeded' && invocation.execution.status !== 'failed')
            return invocation
          const output = mapSegments(invocation.execution.output)
          changed ||= output.changed
          return { ...invocation, execution: { ...invocation.execution, output: output.next } }
        })
        if (!changed)
          return { ...round, toolInvocations }
        const { continuation: _continuation, ...rest } = round
        return { ...rest, toolInvocations }
      }),
    }
  })
  return { ...conversation, turns }
}

function inlineImagesOf(conversation: Conversation) {
  const images: ImageSegment[] = []
  mapImages(conversation, (image) => {
    images.push(image)
    return image
  })
  return images
}

/**
 * Keeps one request under the size limit of the service, so the service never rejects it as too large.
 * 1. It encodes the larger inline images smaller, at the same pixel size.
 * 2. When the request is still too large, it leaves out images, oldest first, so the newest images stay.
 *
 * It returns the conversation unchanged when the request already fits. A request whose text alone is too large
 * still goes out, and the service rejects it.
 */
export async function fitRequestSize(conversation: Conversation, budget: RequestSizeBudget): Promise<Conversation> {
  if (budget.measure(conversation) <= budget.maxBytes)
    return conversation

  const encoded = new Map<string, string>()
  for (const image of inlineImagesOf(conversation)) {
    if (image.url.length < ENCODE_MIN_BYTES || encoded.has(image.url))
      continue
    const smaller = await budget.encode(image.url)
    if (smaller.length < image.url.length)
      encoded.set(image.url, smaller)
  }
  let fitted = encoded.size
    ? mapImages(conversation, image => encoded.has(image.url) ? { ...image, url: encoded.get(image.url)! } : image)
    : conversation

  let leftOut = 0
  const total = inlineImagesOf(fitted).length
  while (budget.measure(fitted) > budget.maxBytes && leftOut < total) {
    leftOut++
    let index = 0
    fitted = mapImages(fitted, image => index++ === 0 ? { type: 'text', text: LEFT_OUT_IMAGE_TEXT } : image)
  }
  return fitted
}
