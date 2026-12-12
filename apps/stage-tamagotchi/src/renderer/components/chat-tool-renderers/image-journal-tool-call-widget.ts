import { defineToolCallWidget, restOf } from '@proj-airi/stage-ui/components'
import { looseObject, optional, parseJson, pipe, safeParse, string } from 'valibot'

import ImageJournalToolCallImage from './image-journal-tool-call-image.vue'
import ImageJournalToolCallWidget from './image-journal-tool-call-widget.vue'

// A call that made an image returns its gallery entry as a JSON string. Other actions and failures return a plain text,
// which the schema rejects, so the chat draws a card for them.
const CreatedImageSchema = pipe(string(), parseJson(), looseObject({
  entryId: string(),
  title: string(),
  prompt: optional(string()),
  mode: optional(string()),
  message: optional(string()),
}))

/**
 * The reply shows the image that a call made, with its title. The row of the call shows every detail: where the image
 * went, the prompt, the image, the title, the gallery entry, and the message to the model.
 */
export const imageJournalToolCallWidget = defineToolCallWidget(ImageJournalToolCallWidget, (result) => {
  const created = safeParse(CreatedImageSchema, result)
  if (!created.success)
    return undefined
  const { entryId, title, prompt, mode, message } = created.output
  return {
    props: { entryId, title, prompt, mode, message },
    rest: restOf(created.output, { entryId: true, title: true, prompt: true, mode: true, message: true }),
  }
}, { reply: ImageJournalToolCallImage })
