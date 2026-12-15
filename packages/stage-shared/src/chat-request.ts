import * as v from 'valibot'

/** The submitted text and fixed routing labels captured before provider execution. These labels are not user authentication. */
export const chatRequestSchema = v.strictObject({
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  turnId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  text: v.pipe(v.string(), v.maxLength(1_048_576)),
  /**
   * Who started the turn, when the owner did not. `card`: a card of a recipe started it with a report. The Host asks for
   * each action of such a turn, because Full and Auto stand for the owner, and a card reports on a timer with text that
   * its code wrote. A request without it keeps the mode of its session.
   */
  origin: v.optional(v.picklist(['card'])),
})

export type ChatRequestInput = v.InferOutput<typeof chatRequestSchema>

/** Only the live desktop request can identify a delivered action in a chat snapshot. */
export const chatDeliverySchema = v.strictObject({
  sessionId: chatRequestSchema.entries.sessionId,
  turnId: chatRequestSchema.entries.turnId,
  requestId: v.string(),
  replyId: v.pipe(v.string(), v.nonEmpty()),
  calls: v.array(v.strictObject({
    index: v.pipe(v.number(), v.integer(), v.minValue(0)),
    callId: v.string(),
    invocationId: v.string(),
    executionId: v.string(),
    hasImage: v.boolean(),
  })),
})

export type ChatDelivery = v.InferOutput<typeof chatDeliverySchema>
