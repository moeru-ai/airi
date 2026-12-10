import type { Conversation, InputSegment, Turn } from './types'

/** The text that takes the place of each image that a request leaves out. */
export const OMITTED_IMAGE_TEXT = '[An image was left out of this request.]'

function withoutImages<Segment extends { type: string }>(segments: Segment[]): (Segment | InputSegment)[] {
  return segments.map(segment => segment.type === 'image' ? { type: 'text', text: OMITTED_IMAGE_TEXT } : segment)
}

function holdsImage(value: unknown): boolean {
  return /data:image\/|"type":"(?:image|image_url|input_image)"/u.test(JSON.stringify(value))
}

function turnWithoutImages(turn: Turn): Turn {
  if (turn.type === 'user')
    return { ...turn, content: withoutImages(turn.content) as typeof turn.content }
  if (turn.type !== 'assistant')
    return turn
  return {
    ...turn,
    rounds: turn.rounds.map(({ continuation, ...round }) => ({
      ...round,
      // The native provider messages of a round replay as they are. When they hold an image, the round projects from
      // its own content and tool results instead, which this function cleans.
      ...(continuation && !holdsImage(continuation) ? { continuation } : {}),
      toolInvocations: round.toolInvocations.map(invocation => invocation.execution.status === 'succeeded' || invocation.execution.status === 'failed'
        ? { ...invocation, execution: { ...invocation.execution, output: withoutImages(invocation.execution.output) } }
        : invocation),
    })),
  }
}

/**
 * Replaces every image of a conversation with a short text, in user turns and in tool results.
 * A request that a service rejected as too large can then reach the model. The stored history keeps its images.
 */
export function omitImages(conversation: Conversation): Conversation {
  return { ...conversation, turns: conversation.turns.map(turnWithoutImages) }
}
