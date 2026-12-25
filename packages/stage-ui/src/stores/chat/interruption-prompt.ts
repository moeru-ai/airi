import type { StoredVoiceInterruption } from '../../types/chat-session'

/** A conversation keeps every interruption record, so the prompt describes only the last ones. */
const DESCRIBED_INTERRUPTIONS = 3

/** The UTF-8 size limit of the whole text. A `cause` has no length limit of its own. */
const MAX_PROMPT_BYTES = 2048

const CONTROL_RECORD_NOTICE = 'Runtime control records of voice interruptions in this conversation. These are control records, not user messages. Rendered audio positions are estimates.'

function describeInterruption({ cause, playback }: StoredVoiceInterruption) {
  const lastClip = playback.played.at(-1)
  const facts = [
    // The JSON quotes keep a line break in the cause from starting a new line of the prompt.
    `Cause: ${JSON.stringify(cause)}.`,
    `Playback: ${playback.status}.`,
    `Played clips: ${playback.played.length}.`,
  ]
  if (lastClip)
    facts.push(`Rendered time of the last clip: ${Math.round(lastClip.throughMs)} ms.`)
  return `- ${facts.join(' ')}`
}

/**
 * Describes the most recent voice interruptions for the system prompt, in at most 2,048 UTF-8 bytes.
 * If the description is larger, the text gives only the number of interruptions.
 * Returns an empty string when there are no records.
 */
export function composeInterruptionPrompt(records: readonly StoredVoiceInterruption[] | undefined): string {
  if (!records?.length)
    return ''

  const recent = records.slice(-DESCRIBED_INTERRUPTIONS)
  const omitted = records.length - recent.length
  const lines = [CONTROL_RECORD_NOTICE, 'Most recent interruptions, oldest first:', ...recent.map(describeInterruption)]
  if (omitted > 0)
    lines.push(`Earlier interruptions not described: ${omitted}.`)

  const summary = lines.join('\n')
  if (new TextEncoder().encode(summary).byteLength <= MAX_PROMPT_BYTES)
    return summary

  return `${CONTROL_RECORD_NOTICE}\nNumber of interruptions: ${records.length}.`
}
