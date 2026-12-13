import type { Conversation, Turn } from '@proj-airi/core-agent'

import { isPlainObject } from 'es-toolkit'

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

/**
 * What happens to one inline image, by its data URL.
 * - A string: the image keeps its place with this smaller data URL.
 * - `null`: a short text takes its place.
 * - `undefined`: the image stays as it is.
 */
type ReplaceImage = (url: string) => string | null | undefined

function isInlineImageUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith('data:image/')
}

/**
 * Replaces images in the native provider messages of a round and keeps everything else.
 * Native messages also hold provider state, such as reasoning, that a later request of the tool loop must send back.
 */
function replaceNativeImages(value: unknown, replace: ReplaceImage): unknown {
  if (Array.isArray(value))
    return value.map(item => replaceNativeImages(item, replace))
  if (!isPlainObject(value))
    return value

  // An xsAI v1 image part.
  if (value.type === 'image' && isInlineImageUrl(value.data)) {
    const next = replace(value.data)
    if (next === undefined)
      return value
    return next === null
      ? { type: 'text', text: LEFT_OUT_IMAGE_TEXT }
      : { ...value, data: next }
  }
  // TODO: Remove persisted v0 Chat Completions and Responses continuation image branches once v0 histories are no longer supported.
  // A Chat Completions content part.
  if (value.type === 'image_url' && isPlainObject(value.image_url) && isInlineImageUrl(value.image_url.url)) {
    const next = replace(value.image_url.url)
    if (next === undefined)
      return value
    return next === null
      ? { type: 'text', text: LEFT_OUT_IMAGE_TEXT }
      : { ...value, image_url: { ...value.image_url, url: next } }
  }
  // A Responses content part.
  if (value.type === 'input_image' && isInlineImageUrl(value.image_url)) {
    const next = replace(value.image_url)
    if (next === undefined)
      return value
    return next === null
      ? { type: 'input_text', text: LEFT_OUT_IMAGE_TEXT }
      : { ...value, image_url: next }
  }

  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceNativeImages(child, replace)]))
}

/** Replaces inline images in user turns, in tool results, and in the native provider messages of each round. */
function replaceImages(conversation: Conversation, replace: ReplaceImage): Conversation {
  const replaceSegments = <Segment extends { type: string }>(segments: Segment[]) => segments.map((segment) => {
    if (segment.type !== 'image' || !('url' in segment) || !isInlineImageUrl(segment.url))
      return segment
    const next = replace(segment.url)
    if (next === undefined)
      return segment
    return (next === null ? { type: 'text', text: LEFT_OUT_IMAGE_TEXT } : { ...segment, url: next }) as Segment
  })

  const turns = conversation.turns.map((turn): Turn => {
    if (turn.type === 'user')
      return { ...turn, content: replaceSegments(turn.content) }
    if (turn.type !== 'assistant')
      return turn
    return {
      ...turn,
      rounds: turn.rounds.map(round => ({
        ...round,
        toolInvocations: round.toolInvocations.map(invocation => invocation.execution.status === 'succeeded' || invocation.execution.status === 'failed'
          ? { ...invocation, execution: { ...invocation.execution, output: replaceSegments(invocation.execution.output) } }
          : invocation),
        // Replacing image parts keeps the shape of each native message, so the data keeps the type of its protocol.
        ...(round.continuation
          ? { continuation: { ...round.continuation, data: replaceNativeImages(round.continuation.data, replace) } as typeof round.continuation }
          : {}),
      })),
    }
  })
  return { ...conversation, turns }
}

/** The distinct inline image URLs of a conversation, oldest first. */
function inlineImageUrlsOf(conversation: Conversation) {
  const urls = new Set<string>()
  replaceImages(conversation, (url) => {
    urls.add(url)
    return undefined
  })
  return [...urls]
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

  const replacements = new Map<string, string | null>()
  for (const url of inlineImageUrlsOf(conversation)) {
    if (url.length < ENCODE_MIN_BYTES)
      continue
    const smaller = await budget.encode(url)
    if (smaller.length < url.length)
      replacements.set(url, smaller)
  }
  const apply = () => replaceImages(conversation, url => replacements.get(url))

  let fitted = replacements.size ? apply() : conversation
  for (const url of inlineImageUrlsOf(conversation)) {
    if (budget.measure(fitted) <= budget.maxBytes)
      break
    replacements.set(url, null)
    fitted = apply()
  }
  return fitted
}
