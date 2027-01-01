import type { ChatHistoryItem, ChatSlicesPart, Recipe } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardDispatchResult, CardModelEffects } from '../libs/bubble-cards/part-runtime'
import type { CardAction, CardEvent } from '../libs/bubble-cards/script'
import type { CardPlace } from '../stores/chat/card-runtime'

import { tool } from '@xsai/text'
import { description, minLength, nullable, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { recipeCardKind } from '../libs/bubble-cards'
import { partTakesEvents } from '../libs/bubble-cards/part-runtime'

export const CARD_EVENT_TOOL_NAME = 'builtIn_cardEvent'

const cardEventParameters = strictObject({
  kind: pipe(string(), minLength(1), description('The kind of the card, one of the kinds that the description lists.')),
  name: nullable(pipe(string(), minLength(1), description('The name of the event, as the card script reads it in `on`. Null to read the card as it is now, with its actions, and send no event.'))),
  value: nullable(pipe(string(), description('The value of the event, as JSON text. Null for none.'))),
  part: nullable(pipe(string(), description('The part that builtIn_showPart returned, when the conversation shows more than one card of the kind. Null for the latest card of the kind.'))),
})

/**
 * What the tool returns. The model reads it as JSON.
 * - `updated`: the event changed what the host keeps of the card: its state, its text, its storage, its timers, or its
 *   end. `text` is the text of the part now.
 * - `unchanged`: the card took the event and kept all of them as they were, for example from a branch of `on` that
 *   takes every other event. Its ask, its report, and its press still come back.
 * - `waits`: the card shows in the reply that the model writes now. It takes the event when the reply ends.
 * - `read`: the card for an event without a name. Only an event of the card writes its text, so `lastText` is the text
 *   of its last event, and the actions follow the storage of now, which another chat can have changed. `ended` marks a
 *   card that takes no more events, `elsewhere` marks a card that another device of the owner runs, which takes no
 *   events here, and `advice` names an action list that fails.
 * - `problems`: the event did not reach a card. Nothing changed.
 *
 * `updated` and `unchanged` carry what the card gives back to the model (see `CardModelEffects`) and the actions that
 * the card takes now.
 */
type CardEventResult
  = | ({ status: 'updated' | 'unchanged', text: string, actions?: CardAction[] } & CardModelEffects)
    | { status: 'read', lastText: string, actions?: CardAction[], ended?: true, elsewhere?: true, advice?: string[] }
    | { status: 'waits' }
    | { status: 'problems', problems: string[] }

/** Where a part of a kind is in a session: the part that `partId` names, or else the latest part of the kind. */
function partOf(messages: readonly ChatHistoryItem[], kind: string, partId: string | null) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== 'assistant' || !message.id)
      continue
    const part = message.slices?.findLast(slice => slice.type === 'part' && slice.kind === kind && (partId === null || slice.id === partId))
    if (part?.type === 'part')
      return { messageId: message.id, part }
  }
  return undefined
}

/**
 * Creates the tool that sends an event from the model to a card that is already in the conversation, for example the
 * next move of the character in a game. The runtime of the part runs it through the card script, and the part changes
 * in place, so a game keeps one board. The model writes no state itself: only the update of the script reaches the part.
 *
 * An event from the model works as a press of the owner, because the model acts for the owner. Its ask and its report
 * come back in the result, and the model answers an ask with the event that it names. Its fetch uses the call that the
 * card makes without a press, at most once a minute. An event with a send, an open, or a save changes nothing, and
 * waits for a press of the owner. A part that ended takes no events.
 *
 * A part that the reply of this turn shows is stored only when the reply ends, and the runtime reads stored parts. Its
 * events wait in `dispatchAfterReply` until then. Such a part is the latest of its kind, so an event without a part goes
 * to it. No model reads the results of these events, so their asks and reports go out as they do after a press.
 */
export async function createCardEventTool(options: {
  recipes: readonly Recipe[]
  sessionId: string
  messages: () => readonly ChatHistoryItem[]
  dispatch: (place: CardPlace, event: CardEvent) => Promise<CardDispatchResult>
  /** Reads a part as it draws now, with the storage of its recipe (see `readCardNow`). */
  read: (recipe: Recipe, card: string, part: ChatSlicesPart, place: CardPlace) => Promise<{ problems: string[], advice: string[], actions: CardAction[] }>
  /** The ledger of the cards on this device, which runs the parts that record it (see `partTakesEvents`). */
  runner: () => string | undefined
  /** The parts that the reply of this turn shows, in order. */
  partsInReply: () => readonly { partId: string, kind: string }[]
  dispatchAfterReply: (partId: string, event: CardEvent) => void
}): Promise<ExecutableTool[]> {
  const cards = options.recipes.flatMap(recipe => (recipe.module ? recipe.cards ?? [] : []).map(card => ({ recipe, card, kind: recipeCardKind(recipe.id, card.name) })))
  if (cards.length === 0)
    return []
  return [
    tool({
      name: CARD_EVENT_TOOL_NAME,
      description: [
        'Sends an event to a card that this conversation shows, as if the card got it, for example your move in a game that its card shows. The card changes in place, so do not show a new part for it.',
        'Use it when the owner asks you to do something on a card, when the steps of a recipe say so, when a card sent you a message that needs your answer in that card, or to start a card that you showed.',
        'A card that lists actions takes them as events: the results of builtIn_showPart and of this tool list them, with the shape of their values. When you act for the owner, send only the actions that the card lists now. When none of them does what the owner asks, the owner does it on the card. Say so, and never say that you changed the card. A card that defines no actions takes the events that its recipe names: the steps of an instructions recipe, or the hint of an answer of a decision. When a result holds an ask, answer it with the event that `ask.name` names, also when the card lists no action.',
        'To read a card without an event, for example after the owner used it in another chat, send the name null. Its actions then follow the card as it draws now. `lastText` is the text of its last event, which another chat can have made old.',
        '`updated` means that the event changed what the card keeps: its state, its text, its storage, or its timers, or that it ended the card. `unchanged` means that it kept all of them, so never say that the card changed. An ask, a report, and a press come in their own fields of either result. A fetch answers later as an event of the card, so the card can change after an `unchanged` result.',
        '`waits` names each use of the event that waits for the owner, for example a timer that repeats. It runs only after the owner approves it on the card, so say that it waits for the approval, never that it runs.',
        'The event works as a press of the owner. The result gives back what the card asks you, which you answer with the event that `ask.name` names, and what it reports. A fetch of the event uses the call that the card makes without a press, at most once a minute.',
        'Nothing says the `line` of an answer that you send here, because your reply speaks. Say those words in your reply.',
        'An event that sends a message, opens a file, or saves a file changes nothing. `press` in the result names it, so ask the owner to press it on the card.',
        'A card that you show in this reply takes the event when the reply ends, so the result is only `waits`. Its result comes after your reply, so say what you sent, never that it is done. Its ask and its report then go out as they do after a press of the owner. An event that sends, opens, or saves changes nothing there, so ask the owner in this reply to press it on the card.',
        `The kinds: ${cards.map(({ recipe, kind }) => `${kind} (recipe "${recipe.name}")`).join(', ')}.`,
      ].join('\n'),
      inputSchema: await toJsonSchema(cardEventParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(cardEventParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'problems', problems: ['The input does not match the schema. Give kind, name, and value as JSON text or null.'] } satisfies CardEventResult)
        const entry = cards.find(({ kind }) => kind === parsed.output.kind)
        if (!entry)
          return JSON.stringify({ status: 'problems', problems: [`No card has the kind "${parsed.output.kind}". Use one of the kinds in the description.`] } satisfies CardEventResult)
        let value: unknown
        try {
          value = parsed.output.value === null ? undefined : JSON.parse(parsed.output.value)
        }
        catch {
          return JSON.stringify({ status: 'problems', problems: ['The value is not JSON text.'] } satisfies CardEventResult)
        }
        const name = parsed.output.name
        const inReply = options.partsInReply().findLast(part => part.kind === entry.kind && (parsed.output.part === null || part.partId === parsed.output.part))
        if (inReply) {
          if (name === null)
            return JSON.stringify({ status: 'problems', problems: ['The card shows in the reply that you write now, so it is not stored yet. Its actions came with builtIn_showPart.'] } satisfies CardEventResult)
          options.dispatchAfterReply(inReply.partId, { name, value })
          return JSON.stringify({ status: 'waits' } satisfies CardEventResult)
        }
        const found = partOf(options.messages(), entry.kind, parsed.output.part)
        if (!found) {
          const problem = parsed.output.part === null
            ? `This conversation shows no card of the kind "${entry.kind}". Show one first with builtIn_showPart.`
            : `This conversation shows no card of the kind "${entry.kind}" with the part "${parsed.output.part}". Give the part that builtIn_showPart returned, or null for the latest card.`
          return JSON.stringify({ status: 'problems', problems: [problem] } satisfies CardEventResult)
        }
        const place = { sessionId: options.sessionId, messageId: found.messageId, partId: found.part.id, kind: entry.kind }
        // A card of another device shows its text here and takes no events, so it lists no actions either.
        const elsewhere = !found.part.ended && !partTakesEvents(found.part, options.runner())
        if (name === null) {
          if (found.part.ended)
            return JSON.stringify({ status: 'read', lastText: found.part.text, ended: true } satisfies CardEventResult)
          if (elsewhere)
            return JSON.stringify({ status: 'read', lastText: found.part.text, elsewhere: true } satisfies CardEventResult)
          const now = await options.read(entry.recipe, entry.card.name, found.part, place)
          if (now.problems.length)
            return JSON.stringify({ status: 'problems', problems: now.problems } satisfies CardEventResult)
          return JSON.stringify({ status: 'read', lastText: found.part.text, ...(now.actions.length ? { actions: now.actions } : {}), ...(now.advice.length ? { advice: now.advice } : {}) } satisfies CardEventResult)
        }
        if (elsewhere)
          return JSON.stringify({ status: 'problems', problems: ['The card runs on another device of the owner, so it takes no events here.'] } satisfies CardEventResult)
        const result = await options.dispatch(place, { name, value })
        if (result.status === 'problem')
          return JSON.stringify({ status: 'problems', problems: [result.problem] } satisfies CardEventResult)
        return JSON.stringify({ status: result.changed ? 'updated' : 'unchanged', text: result.text, ...result.model, ...(result.actions ? { actions: result.actions } : {}) } satisfies CardEventResult)
      },
    }),
  ]
}
