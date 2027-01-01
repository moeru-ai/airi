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
    /**
     * The script of the card makes this one call, and no turn of the chat reads it. The Host gives the result back to the
     * call, and runs a command beside the commands of the chat until it ends or the card stops it.
     */
    script: v.optional(v.literal(true)),
    /** The owner always allows the tools of this recipe, so the Host runs the calls of its scripts as in Full. */
    allowed: v.optional(v.literal(true)),
  })),
})

export type ChatRequestInput = v.InferOutput<typeof chatRequestSchema>
