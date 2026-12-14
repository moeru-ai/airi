import type { InferOutput } from 'valibot'
import type { FunctionalComponent } from 'vue'

import type { BubbleCardEntry, BubbleCardOwner, BubblePart, BubblePartPlace } from '../../../libs/bubble-cards'
import type { CardScript } from '../../../libs/bubble-cards/script'
import type { ChatSlices } from '../../../types/chat'

import { array, check, number, object, optional, pipe, string } from 'valibot'
import { h } from 'vue'

import BubbleImage from './components/bubble-image.vue'
import ChatReplyCard from './components/reply-card.vue'
import ChatReplyChoices from './components/reply-choices.vue'
import ScriptCard from './components/script-card.vue'
import ChatSticker from './components/sticker.vue'

import { BubbleCards, defineBubbleCard } from '../../../libs/bubble-cards'
import { evaluateCard } from '../../../libs/cards/program'
import { questionsText } from '../../../tools/ask-questions'

const imageDataSchema = pipe(
  object({
    /** A chat asset reference, a data URL, or a URL. A sent image holds an asset reference. */
    src: optional(string()),
    /** An entry of the gallery. An image journal call made it. */
    entryId: optional(string()),
    title: optional(string()),
    /** The preview of a synced image, shown until the image itself loads. */
    thumbnail: optional(object({ url: string(), width: number(), height: number() })),
  }),
  // A synced image shows its preview before its message holds the image itself.
  check(data => Boolean(data.src || data.entryId || data.thumbnail)),
)

/** The data of the `image` card. */
export type BubbleImageData = InferOutput<typeof imageDataSchema>

const stickerDataSchema = object({ stickerId: string() })
const cardDataSchema = object({ program: string(), text: string() })
const choicesDataSchema = object({
  questions: array(object({
    header: string(),
    question: string(),
    options: array(object({ label: string(), description: optional(string()) })),
  })),
  answers: optional(array(string())),
})

type PlacedData<TData> = FunctionalComponent<{ data: TData, place: BubblePartPlace }>

const StickerCard: PlacedData<{ stickerId: string }> = props => h(ChatSticker, { stickerId: props.data.stickerId })
const ProgramCard: PlacedData<{ program: string, text: string }> = props => h(ChatReplyCard, {
  card: { type: 'card', ...props.data },
  messageId: props.place.messageId,
})
const ChoicesCard: PlacedData<InferOutput<typeof choicesDataSchema>> = props => h(ChatReplyChoices, {
  choices: { type: 'choices', ...props.data },
  messageId: props.place.messageId,
  choicesIndex: props.place.occurrence,
})

/** The card table of the chat, with the official cards. */
export const chatBubbleCards = new BubbleCards()
chatBubbleCards.use(defineBubbleCard({ kind: 'image', schema: imageDataSchema, component: BubbleImage }))
chatBubbleCards.use(defineBubbleCard({ kind: 'sticker', schema: stickerDataSchema, component: StickerCard }))
chatBubbleCards.use(defineBubbleCard({ kind: 'card', schema: cardDataSchema, component: ProgramCard }))
chatBubbleCards.use(defineBubbleCard({ kind: 'choices', schema: choicesDataSchema, component: ChoicesCard }))

/**
 * Reads a slice of a reply as a part. Text, tool calls, and their results stay with the core, so they read as nothing.
 */
export function replyPartOf(slice: ChatSlices): BubblePart | undefined {
  switch (slice.type) {
    case 'sticker':
      return { kind: 'sticker', data: { stickerId: slice.stickerId }, text: slice.stickerId }
    case 'card':
      return { kind: 'card', data: { program: slice.program, text: slice.text }, text: slice.text }
    case 'choices':
      return { kind: 'choices', data: { questions: slice.questions, answers: slice.answers }, text: questionsText(slice) }
    case 'part':
      return { kind: slice.kind, data: slice.data, text: slice.text }
    default:
      return undefined
  }
}

/**
 * The card of a card script. It draws a part when the script returns a program without problems. Otherwise the part
 * shows its text, for example when the data comes from an older version of the script.
 */
export function defineScriptCard(card: {
  kind: string
  replaces?: true
  owner: BubbleCardOwner
  script: CardScript
  example?: { data: unknown, text: string }
}): BubbleCardEntry {
  return {
    kind: card.kind,
    replaces: card.replaces,
    owner: card.owner,
    example: card.example && { kind: card.kind, ...card.example },
    draw: (part, place) => {
      const program = card.script.view(part.data)
      if (!program || evaluateCard(program).problems.length > 0)
        return undefined
      return { component: ScriptCard, props: { data: part.data, place, kind: part.kind, program, script: card.script } }
    },
  }
}
