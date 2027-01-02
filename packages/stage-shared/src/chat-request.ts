import * as v from 'valibot'

import { turboLaneSchema } from './terminal-approval'

/** The submitted text and fixed routing labels captured before provider execution. These labels are not user authentication. */
export const chatRequestSchema = v.strictObject({
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  turnId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  text: v.pipe(v.string(), v.maxLength(1_048_576)),
  /**
   * Who started the turn, when the owner did not. `card`: a card of the recipe `recipeId` wrote its text, with a report
   * or with a message that it sent when the owner pressed it. Full and Auto stand for the owner, and a card can report on
   * a timer, so the Host asks for each action of such a turn on every lane that `keeps` does not name. `keeps` holds the
   * lanes, `terminal` and `computer_use`, on which the owner let the cards of that recipe keep the mode of the session.
   * A request without `origin` keeps the mode of its session.
   */
  origin: v.optional(v.strictObject({
    kind: v.literal('card'),
    recipeId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    /** The name of the recipe, which the approval card shows. */
    recipeName: v.optional(v.string()),
    keeps: v.optional(v.array(turboLaneSchema)),
  })),
  /**
   * The caller waits for each action and stops it itself, for example the script of a card. The Host then gives the result
   * back in the same call, keeps the question for the owner as long as the caller waits, and runs a command beside the
   * commands of the chat, which wait for each other.
   */
  waits: v.optional(v.literal(true)),
})

export type ChatRequestInput = v.InferOutput<typeof chatRequestSchema>
