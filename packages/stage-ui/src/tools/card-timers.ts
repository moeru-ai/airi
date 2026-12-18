import type { ChatSlicesPart, ToolContent } from '@proj-airi/core-agent'
import type { Tool } from '@xsai/shared-chat'

import type { CardTimerStall } from '../database/repos/card-wakes.repo'
import type { CardTimerView } from '../stores/chat/card-runtime'

import { rawTool } from '@xsai/tool'
import { formatISO } from 'date-fns'
import { nanoid } from 'nanoid'
import { array, description, literal, minLength, object, optional, parseJson, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { timerRepeats } from '../stores/chat/card-runtime'
import { CARD_EVENT_TOOL_NAME } from './card-event'

export const LIST_TIMERS_TOOL_NAME = 'builtIn_listTimers'
const STOP_TIMER_TOOL_NAME = 'builtIn_stopTimer'

/** The kind of the official card that lists the timers. It reads the timers as they are now, so its data is empty. */
export const TIMERS_PART_KIND = 'timers'

/** A timer as the model reads it. Times are ISO 8601 in the time of this device. */
interface ListedTimer {
  key: string
  /** The name of the timer in its card, which tells two timers of one card apart. */
  name: string
  recipe?: string
  /** The text of the card that set it. */
  card?: string
  /** Whether it comes again: the owner allowed it to, or its card gave words for when it comes. */
  repeats: boolean
  /** The words of the card for when it comes again. */
  every?: string
  /** When it fires next. A stalled timer has no next time. */
  next?: string
  /** The time that a stalled timer was due at. */
  due?: string
  missed?: string
  stalled?: CardTimerStall
  conversation?: string
}

/**
 * What the list tool returns. The model reads it as JSON.
 * - `shown`: the reply shows the card of the timers, which `part` names, and `timers` lists them.
 */
interface ListTimersResult { status: 'shown', part: string, timers: ListedTimer[] }

/**
 * What the stop tool returns.
 * - `stopped`: the timer is gone. `cardNotified` says whether a part of its card keeps the result of the event of the
 *   timer with `{ stopped: true }`. A card whose chat is deleted has no part.
 * - `problems`: no timer has the key. Nothing changed.
 */
type StopTimerResult = { status: 'stopped', cardNotified: boolean } | { status: 'problems', problems: string[] }

const listTimersParameters = strictObject({})
const stopTimerParameters = strictObject({
  key: pipe(string(), minLength(1), description(`The key of a timer, as ${LIST_TIMERS_TOOL_NAME} returned it.`)),
})

// A finished call holds its result as JSON text. The text of the card names the timers as the call listed them.
const recordedResultSchema = pipe(string(), parseJson(), object({
  status: literal('shown'),
  part: string(),
  timers: array(object({ next: optional(string()), due: optional(string()), stalled: optional(string()), every: optional(string()), card: optional(string()) })),
}))

/** The card of the timers that a finished list call adds to the reply. Its text names the timers for copy and the model. */
function timersPartOf(_args: string, result: unknown): ChatSlicesPart[] {
  const outcome = safeParse(recordedResultSchema, result)
  if (!outcome.success)
    return []
  const text = outcome.output.timers.map(timer => [timer.stalled ? `stalled (${timer.stalled}), due ${timer.due}` : timer.every ?? timer.next, timer.card].filter(Boolean).join(' · ')).join('\n')
  return [{ type: 'part', id: outcome.output.part, kind: TIMERS_PART_KIND, data: {}, text }]
}

/** Calls of the list tool add the card of the timers to the reply, under the call. */
export const listTimersContent: ToolContent = { kind: 'part', contentOf: timersPartOf }

/**
 * Creates the tools that list the timers of the cards and stop one. The list shows the card of the timers in the reply,
 * where the owner stops a timer with a press. The stop tool lets the character stop one when the owner asks in words.
 * `timers` reads the timers of the profile now. `stop` stops one in the context that runs the timers and says whether
 * its card got the stop.
 */
export async function createTimerTools(options: {
  timers: () => readonly CardTimerView[]
  stop: (key: string) => Promise<boolean>
  recipeName: (recipeId: string) => string | undefined
  conversation: (sessionId: string) => string | undefined
}): Promise<Tool[]> {
  const tools: Tool[] = [
    rawTool({
      name: LIST_TIMERS_TOOL_NAME,
      description: [
        'Lists the timers that the cards of recipes set, and shows them to the owner as a card in your reply, where each one can be stopped. Use it when the owner asks about reminders or timers.',
        'A timer belongs to its card, and the card sets its next time. To change when a timer comes, send its card an event with',
        `${CARD_EVENT_TOOL_NAME} when this conversation shows the card. Otherwise tell the owner to change it on the card.`,
      ].join(' '),
      parameters: await toJsonSchema(listTimersParameters),
      execute: async () => {
        const timers = [...options.timers()].sort((a, b) => a.at - b.at).map((timer): ListedTimer => ({
          key: timer.key,
          name: timer.name,
          repeats: timerRepeats(timer),
          ...(options.recipeName(timer.recipeId) ? { recipe: options.recipeName(timer.recipeId) } : {}),
          ...(timer.text ? { card: timer.text } : {}),
          ...(timer.every ? { every: timer.every } : {}),
          ...(timer.stalled ? { due: formatISO(timer.at), stalled: timer.stalled } : { next: formatISO(timer.at) }),
          ...(timer.missed !== undefined ? { missed: formatISO(timer.missed) } : {}),
          ...(options.conversation(timer.sessionId) ? { conversation: options.conversation(timer.sessionId) } : {}),
        }))
        return JSON.stringify({ status: 'shown', part: nanoid(), timers } satisfies ListTimersResult)
      },
    }),
  ]
  // The tool stays in every request, also without timers, so the tool list of a session stays the same across turns.
  return [...tools, rawTool({
    name: STOP_TIMER_TOOL_NAME,
    description: `Stops a timer that ${LIST_TIMERS_TOOL_NAME} listed, or removes a stalled one, when the owner asks. Its card gets the event of the timer with { stopped: true }. A card in an archived chat shows the stop when its chat comes back. A card in a deleted chat is gone, which cardNotified: false in the result tells.`,
    parameters: await toJsonSchema(stopTimerParameters),
    execute: async (rawInput) => {
      const parsed = safeParse(stopTimerParameters, rawInput)
      if (!parsed.success)
        return JSON.stringify({ status: 'problems', problems: ['Give the key of a timer.'] } satisfies StopTimerResult)
      if (!options.timers().some(timer => timer.key === parsed.output.key))
        return JSON.stringify({ status: 'problems', problems: [`No timer has the key ${parsed.output.key}. List the timers again.`] } satisfies StopTimerResult)
      const cardNotified = await options.stop(parsed.output.key)
      return JSON.stringify({ status: 'stopped', cardNotified } satisfies StopTimerResult)
    },
  })]
}
