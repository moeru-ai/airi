import * as v from 'valibot'

const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const message = v.strictObject({ id, at: timestamp })

export const persistedTurnSchema = v.strictObject({
  userMessage: v.strictObject({ ...message.entries, text: v.pipe(v.string(), v.maxLength(4096)) }),
  assistantMessage: message,
})

export type PersistedTurn = v.InferOutput<typeof persistedTurnSchema>
export const memoryRecallProtocol = 'm3/1'
export const recallContextLimit = 4
export const recallContextTextLimit = 1024

const recallObservation = v.strictObject({
  id,
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(recallContextTextLimit)),
  observedAt: timestamp,
})

/** Only authored text and timestamps cross the native retrieval context boundary. */
export const memoryRecallContextSchema = v.strictObject({
  version: v.literal(memoryRecallProtocol),
  mode: v.picklist(['automatic', 'deliberate']),
  current: v.strictObject({
    ...recallObservation.entries,
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  }),
  recent: v.pipe(v.array(recallObservation), v.maxLength(recallContextLimit)),
})
export type MemoryRecallContext = v.InferOutput<typeof memoryRecallContextSchema>
