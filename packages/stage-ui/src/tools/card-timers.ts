import type { ChatSlicesPart, ToolContent } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardTimerStall } from '../libs/bubble-cards/card-ledger'
import type { CardTimerStop, CardTimerView } from '../stores/chat/card-runtime'

import { tool } from '@xsai/text'
import { formatISO } from 'date-fns'
import { nanoid } from 'nanoid'
import { array, description, literal, minLength, object, optional, parseJson, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { timerRepeats } from '../stores/chat/card-runtime'
import { CARD_EVENT_TOOL_NAME } from './card-event'

export const LIST_TIMERS_TOOL_NAME = 'builtIn_listTimers'
export const STOP_TIMER_TOOL_NAME = 'builtIn_stopTimer'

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
  /** When it fires next. A stalled timer and a timer that waits for the owner have no next time. */
  next?: string
  /** The time that a stalled timer was due at. */
  due?: string
  missed?: string
  stalled?: CardTimerStall
  /** The next time that its card asked for waits for the owner to allow it on the card. */
  waiting?: { name: string, at: string, every?: string }
  /** The other timers of its chain, which a stop of it stops too. */
  stopsWith?: string[]
  conversation?: string
}

/**
 * What the list tool returns. The model reads it as JSON.
 * - `shown`: the reply shows the card of the timers, which `part` names, and `timers` lists them.
 * - `problems`: no context read the timers yet, or they did not start, so the list does not say which timers there are.
 */
type ListTimersResult
  = | { status: 'shown', part: string, timers: ListedTimer[] }
    | { status: 'problems', problems: string[] }

/**
 * What the stop tool returns.
 * - `stopped`: the timer and the other timers of its chain, `alsoStopped`, are gone. `card` says what the card did with
 *   the stop: `notified` when a part of the card keeps the result, `gone` when its chat is deleted, and `failed` when
 *   its script failed on the stop.
 * - `problems`: nothing changed, because no timer has the key or no window runs the timers now.
 */
type StopTimerResult
  = | { status: 'stopped', card: 'notified' | 'gone' | 'failed', alsoStopped: string[] }
    | { status: 'problems', problems: string[] }

const listTimersParameters = strictObject({})
const stopTimerParameters = strictObject({
  key: pipe(string(), minLength(1), description(`The key of a timer, as ${LIST_TIMERS_TOOL_NAME} returned it.`)),
})

// A finished call holds its result as JSON text. The text of the card names the timers as the call listed them.
const recordedResultSchema = pipe(string(), parseJson(), object({
  status: literal('shown'),
  part: string(),
  timers: array(object({ next: optional(string()), due: optional(string()), stalled: optional(string()), every: optional(string()), card: optional(string()), waiting: optional(object({ at: string(), every: optional(string()) })) })),
}))

/** The words of one timer in the text of the card of the timers. */
function timerLineOf(timer: { next?: string, due?: string, stalled?: string, every?: string, waiting?: { at: string, every?: string } }) {
  if (timer.stalled)
    return `stalled (${timer.stalled}), due ${timer.due}`
  if (timer.waiting)
    return `waiting for the owner: ${timer.waiting.every ?? timer.waiting.at}`
  return timer.every ?? timer.next
}

/** The card of the timers that a finished list call adds to the reply. Its text names the timers for copy and the model. */
function timersPartOf(_args: string, result: unknown): ChatSlicesPart[] {
  const outcome = safeParse(recordedResultSchema, result)
  if (!outcome.success)
    return []
  const text = outcome.output.timers.map(timer => [timerLineOf(timer), timer.card].filter(Boolean).join(' · ')).join('\n')
  return [{ type: 'part', id: outcome.output.part, kind: TIMERS_PART_KIND, data: {}, text }]
}

/** Calls of the list tool add the card of the timers to the reply, under the call. */
export const listTimersContent: ToolContent = { kind: 'part', contentOf: timersPartOf }

/**
 * Creates the tools that list the timers of the cards and stop one. The list shows the card of the timers in the reply,
 * where the owner stops a timer with a press. The stop tool lets the character stop one when the owner asks in words.
 * `timers` reads the timers of the profile now. `stop` stops one in the context that runs the timers. Both tools stay
 * in every request, also without timers, so the tool list of a session stays the same across turns.
 */
export async function createTimerTools(options: {
  timers: () => readonly CardTimerView[]
  /** Whether a context read the timers: `ready`, `loading`, or why they did not start. */
  state: () => 'ready' | 'loading' | { problem: string }
  stop: (key: string) => Promise<CardTimerStop>
  recipeName: (recipeId: string) => string | undefined
  conversation: (sessionId: string) => string | undefined
}): Promise<ExecutableTool[]> {
  const listed = (timer: CardTimerView): ListedTimer => {
    const recipe = options.recipeName(timer.recipeId)
    const conversation = options.conversation(timer.sessionId)
    let when: Pick<ListedTimer, 'next' | 'due' | 'stalled' | 'waiting'> = { next: formatISO(timer.at) }
    if (timer.stalled)
      when = { due: formatISO(timer.at), stalled: timer.stalled }
    else if (timer.asking)
      when = { waiting: { name: timer.asking.name, at: formatISO(timer.asking.at), ...(timer.asking.every ? { every: timer.asking.every } : {}) } }
    return {
      key: timer.key,
      name: timer.name,
      repeats: timerRepeats(timer),
      ...(recipe ? { recipe } : {}),
      ...(timer.text ? { card: timer.text } : {}),
      ...(timer.every ? { every: timer.every } : {}),
      ...when,
      ...(timer.missed !== undefined ? { missed: formatISO(timer.missed) } : {}),
      ...(timer.stopsWith ? { stopsWith: timer.stopsWith } : {}),
      ...(conversation ? { conversation } : {}),
    }
  }
  return [
    tool({
      name: LIST_TIMERS_TOOL_NAME,
      description: [
        'Lists the timers that the cards of recipes set. The owner sees them as a card in your reply and can stop each one there. Use it when the owner asks about reminders or timers.',
        'A timer with `waiting` waits for the owner to allow it on the card, and `stopsWith` names the other timers that a stop of it stops.',
        'A timer belongs to its card, and the card sets its next time. To change when a timer comes, send its card an event with',
        `${CARD_EVENT_TOOL_NAME} when this conversation shows the card. Otherwise tell the owner to change it on the card.`,
      ].join(' '),
      inputSchema: await toJsonSchema(listTimersParameters) as JSONSchema7,
      strict: true,
      execute: async () => {
        const state = options.state()
        if (state === 'loading')
          return JSON.stringify({ status: 'problems', problems: ['No window read the timers yet. Try again soon.'] } satisfies ListTimersResult)
        if (state !== 'ready')
          return JSON.stringify({ status: 'problems', problems: [`The timers of the cards did not start: ${state.problem}`] } satisfies ListTimersResult)
        const timers = [...options.timers()].sort((a, b) => a.at - b.at).map(listed)
        return JSON.stringify({ status: 'shown', part: nanoid(), timers } satisfies ListTimersResult)
      },
    }),
    tool({
      name: STOP_TIMER_TOOL_NAME,
      description: [
        `Stops a timer that ${LIST_TIMERS_TOOL_NAME} listed, or removes a stalled one, when the owner asks.`,
        'The other timers of its chain, the timers that its events and their answers set, stop with it. The list names them in `stopsWith`, and `alsoStopped` names them after the stop.',
        'Its card gets the event of each timer with { stopped: true }.',
        '`card` says what the host knows of the card: `notified` when the card took the stop as an event, also later in an archived chat, `gone` when its chat is deleted, and `failed` when its script failed on the stop. The script of the card decides what it shows after the stop, so read the card with builtIn_cardEvent and the name null before you say what it shows.',
      ].join(' '),
      inputSchema: await toJsonSchema(stopTimerParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(stopTimerParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'problems', problems: ['Give the key of a timer.'] } satisfies StopTimerResult)
        const stop = await options.stop(parsed.output.key)
        if (stop.status === 'not-found')
          return JSON.stringify({ status: 'problems', problems: [`No timer has the key ${parsed.output.key}. List the timers again.`] } satisfies StopTimerResult)
        if (stop.status === 'not-running')
          return JSON.stringify({ status: 'problems', problems: ['No window runs the timers at the moment, for example while another window takes them over. Try again soon.'] } satisfies StopTimerResult)
        return JSON.stringify(stop satisfies StopTimerResult)
      },
    }),
  ]
}
