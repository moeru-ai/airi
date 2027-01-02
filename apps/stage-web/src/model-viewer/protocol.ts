import * as v from 'valibot'

/**
 * The messages between the model viewer page and the page that embeds it.
 *
 * The embedding page sends commands with `postMessage`. The viewer answers with events.
 * Both carry `channel`, so each side ignores messages from other scripts.
 */
export const modelViewerChannel = 'airi-model-viewer'

export const modelViewerFormats = ['vrm', 'live2d'] as const
export type ModelViewerFormat = typeof modelViewerFormats[number]

export const modelViewerFramings = ['full', 'half', 'face'] as const
export type ModelViewerFraming = typeof modelViewerFramings[number]

const hexColorSchema = v.pipe(v.string(), v.hexColor())

/** The query of the page URL. It sets the first state, before the first command arrives. */
export const modelViewerQuerySchema = v.object({
  src: v.pipe(v.string(), v.url(), v.startsWith('https://')),
  format: v.picklist(modelViewerFormats),
  background: v.optional(hexColorSchema, '#f5f5f5'),
})
export type ModelViewerQuery = v.InferOutput<typeof modelViewerQuerySchema>

export const modelViewerCommandSchema = v.object({
  channel: v.literal(modelViewerChannel),
  command: v.variant('type', [
    v.object({ type: v.literal('set-background'), color: hexColorSchema }),
    v.object({ type: v.literal('set-framing'), framing: v.picklist(modelViewerFramings) }),
    v.object({ type: v.literal('play-expression'), name: v.pipe(v.string(), v.minLength(1)) }),
    v.object({ type: v.literal('play-mouth-test') }),
  ]),
})
export type ModelViewerCommand = v.InferOutput<typeof modelViewerCommandSchema>['command']

export type ModelViewerEvent
  = | { type: 'progress', ratio: number }
    | { type: 'ready', expressions: string[] }
    /** A Live2D model registers its expressions after it shows, so the list can change after `ready`. */
    | { type: 'expressions', expressions: string[] }
    | { type: 'failed', message: string }

export interface ModelViewerEventMessage {
  channel: typeof modelViewerChannel
  event: ModelViewerEvent
}
