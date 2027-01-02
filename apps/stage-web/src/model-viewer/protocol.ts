import { defineEventa } from '@moeru/eventa'

import * as v from 'valibot'

/**
 * The contract between the model viewer page and the page that embeds it.
 *
 * Both sides use the Eventa window-message adapter on `modelViewerChannel`.
 * The embedding page sends the commands. The viewer sends the events.
 * An embedding page outside this repository copies the channel and the event ids.
 */
export const modelViewerChannel = 'airi:model-viewer'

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

// Commands come from another site, so the viewer validates each payload.
export const modelViewerBackgroundSchema = v.object({ color: hexColorSchema })
export const modelViewerFramingSchema = v.object({ framing: v.picklist(modelViewerFramings) })
export const modelViewerExpressionSchema = v.object({ name: v.pipe(v.string(), v.minLength(1)) })

export const modelViewerSetBackgroundEvent = defineEventa<v.InferOutput<typeof modelViewerBackgroundSchema>>('eventa:event:model-viewer:set-background')
export const modelViewerSetFramingEvent = defineEventa<v.InferOutput<typeof modelViewerFramingSchema>>('eventa:event:model-viewer:set-framing')
export const modelViewerPlayExpressionEvent = defineEventa<v.InferOutput<typeof modelViewerExpressionSchema>>('eventa:event:model-viewer:play-expression')
export const modelViewerPlayMouthTestEvent = defineEventa<void>('eventa:event:model-viewer:play-mouth-test')

export const modelViewerProgressEvent = defineEventa<{ ratio: number }>('eventa:event:model-viewer:progress')
export const modelViewerReadyEvent = defineEventa<{ expressions: string[] }>('eventa:event:model-viewer:ready')
/** A Live2D model registers its expressions after it shows, so the list can change after ready. */
export const modelViewerExpressionsEvent = defineEventa<{ expressions: string[] }>('eventa:event:model-viewer:expressions')
export const modelViewerFailedEvent = defineEventa<{ message: string }>('eventa:event:model-viewer:failed')
