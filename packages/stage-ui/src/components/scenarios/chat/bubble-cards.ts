import type { InferOutput } from 'valibot'
import type { FunctionalComponent } from 'vue'

import type { BubbleCardEntry, BubbleCardOwner, BubblePart } from '../../../libs/bubble-cards'
import type { CardScript } from '../../../libs/bubble-cards/script'
import type { ChatSlices } from '../../../types/chat'

import { array, check, number, object, optional, pipe, safeParse, string } from 'valibot'
import { h } from 'vue'

import CardView from '../../../libs/cards/card-view.vue'
import BubbleImage from './components/bubble-image.vue'
import ChatReplyCard from './components/reply-card.vue'
import ChatReplyChoices from './components/reply-choices.vue'
import ScriptCard from './components/script-card.vue'
import ChatSticker from './components/sticker.vue'

import { bubbleAssets, BubbleCards, defineBubbleCard } from '../../../libs/bubble-cards'
import { evaluateCard } from '../../../libs/cards/program'
import { useBackgroundStore } from '../../../stores/background'
import { questionsText } from '../../../tools/ask-questions'

const imageDataSchema = pipe(
  object({
    /**
     * A reference to a file of this device, for example `gallery:<entryId>`, a chat asset reference, a data URL, or a
     * URL. A sent image holds a chat asset reference.
     */
    src: optional(string()),
    title: optional(string()),
    /** The preview of a synced image, shown until the image itself loads. */
    thumbnail: optional(object({ url: string(), width: number(), height: number() })),
  }),
  // A synced image shows its preview before its message holds the image itself.
  check(data => Boolean(data.src || data.thumbnail)),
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
})
/** The state of the questions card: the answers of the owner, one for each question. */
const answersSchema = array(string())

type CardProps<TData> = FunctionalComponent<{ data: TData, state: unknown }>

const StickerCard: CardProps<{ stickerId: string }> = props => h(ChatSticker, { stickerId: props.data.stickerId })
const ProgramCard: CardProps<{ program: string, text: string }> = props => h(ChatReplyCard, { card: { type: 'card', ...props.data } })
const ChoicesCard: CardProps<InferOutput<typeof choicesDataSchema>> = (props) => {
  const answers = safeParse(answersSchema, props.state)
  return h(ChatReplyChoices, { choices: { type: 'choices', questions: props.data.questions, answers: answers.success ? answers.output : undefined } })
}

/** The card table of the chat, with the official cards. */
export const chatBubbleCards = new BubbleCards()
chatBubbleCards.use(defineBubbleCard({ kind: 'image', schema: imageDataSchema, component: BubbleImage }))
chatBubbleCards.use(defineBubbleCard({ kind: 'sticker', schema: stickerDataSchema, component: StickerCard }))
chatBubbleCards.use(defineBubbleCard({ kind: 'card', schema: cardDataSchema, component: ProgramCard, pendingKey: 'stage.chat.reply-card.drawing' }))
chatBubbleCards.use(defineBubbleCard({ kind: 'choices', schema: choicesDataSchema, component: ChoicesCard, pendingKey: 'stage.chat.reply-choices.writing', last: true }))

// The image gallery holds the images that an image journal call made. A part names one as `gallery:<entryId>`. The store
// is read when a card asks, because a card draws only inside an app with Pinia.
bubbleAssets.use('gallery', id => useBackgroundStore().getBackgroundUrl(id) ?? undefined)

/**
 * Reads a slice of a reply as a part. Text, tool calls, and their results stay with the core, so they read as nothing.
 * A stored shape of today names its part by its position, which never changes in a stored message.
 */
export function replyPartOf(slice: ChatSlices, index: number): BubblePart | undefined {
  const id = `slice:${index}`
  switch (slice.type) {
    case 'sticker':
      return { id, kind: 'sticker', data: { stickerId: slice.stickerId }, text: slice.stickerId }
    case 'card':
      return { id, kind: 'card', data: { program: slice.program, text: slice.text }, text: slice.text }
    case 'choices':
      return { id, kind: 'choices', data: { questions: slice.questions }, state: slice.answers, text: questionsText(slice) }
    case 'part':
      return { id: slice.id, kind: slice.kind, data: slice.data, state: slice.state, text: slice.text }
    default:
      return undefined
  }
}

/**
 * The card of a card script. It draws a part when the script returns a program without problems. Otherwise the part
 * falls to the card under it, for example when the data comes from an older version of the script.
 */
export function defineScriptCard(card: {
  kind: string
  replaces?: true
  owner: BubbleCardOwner
  script: CardScript
  /** The name of the card in the `cards` of the module. */
  name?: string
  example?: { data: unknown, text: string }
  pending?: string
}): BubbleCardEntry {
  return {
    kind: card.kind,
    replaces: card.replaces,
    owner: card.owner,
    example: card.example && { id: 'example', kind: card.kind, ...card.example },
    pending: card.pending,
    draw: (part) => {
      const program = card.script.view(part.data, part.state, card.name)
      if (!program || evaluateCard(program, undefined, { scripted: true }).problems.length > 0)
        return undefined
      return { component: ScriptCard, props: { part, program, script: card.script, card: card.name } }
    },
  }
}

/**
 * The card of a template: a card program that reads its part through `Query("part", {}, defaults)`. A template has no
 * code and no actions, so it suits a card that only shows its part. A template that does not draw the part lets it fall
 * to the card under it.
 */
export function defineTemplateCard(card: {
  kind: string
  replaces?: true
  owner: BubbleCardOwner
  template: string
  example?: { data: unknown, text: string }
  pending?: string
}): BubbleCardEntry {
  return {
    kind: card.kind,
    replaces: card.replaces,
    owner: card.owner,
    example: card.example && { id: 'example', kind: card.kind, ...card.example },
    pending: card.pending,
    draw: (part) => {
      // A part without a state reads `null`, so a template can test for it.
      const data = { data: part.data, state: part.state ?? null }
      if (evaluateCard(card.template, data).problems.length > 0)
        return undefined
      return { component: CardView, props: { program: card.template, data } }
    },
  }
}
