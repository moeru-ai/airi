import type { GenericSchema } from 'valibot'
import type { Component } from 'vue'

import { safeParse } from 'valibot'
import { shallowReactive } from 'vue'

/**
 * One piece of a chat bubble that a card draws. The chat reads it from what a message stores: a slice of a reply, or a
 * content part of a sent message. See `docs/ai/adr/2026-12-15-bubble-cards.md`.
 */
export interface BubblePart {
  /** The card table finds the card of the part by this name. */
  kind: string
  /** JSON. The card of the kind owns its shape. */
  data: unknown
  /** The part as plain text. The bubble shows it when no card draws the part. */
  text: string
}

/** Where a part sits. Cards whose actions belong to their message read it. */
export interface BubblePartPlace {
  /** The message that holds the part. A reply that streams now has none yet. */
  messageId?: string
  /** The position of the part among the parts of its kind in the message, counted from zero. */
  occurrence: number
}

/** The registration that brings a card. The settings page names it on the card. */
export type BubbleCardOwner
  = | { type: 'official' }
    | { type: 'extension', id: string }
    | { type: 'recipe', id: string }

const officialOwner: BubbleCardOwner = Object.freeze({ type: 'official' })

/** The card of one kind, as its module defines it. */
export interface BubbleCard<TData> {
  kind: string
  /** Takes over a kind that has a card. Without it, the table refuses a kind that has a card. */
  replaces?: true
  /** A part whose data fails the schema shows its text. */
  schema: GenericSchema<unknown, TData>
  component: Component<{ data: TData, place: BubblePartPlace }>
  /** @default the official owner */
  owner?: BubbleCardOwner
  /** A part that shows how the card draws. The settings page draws it. */
  example?: { data: TData, text: string }
}

/** What draws one part: the component of its card, and its props. A component card gets the data that passed its schema. */
export interface BubbleCardView {
  component: Component
  props: { data: unknown, place: BubblePartPlace } & Record<string, unknown>
}

/**
 * A card in the table. It keeps the schema and the component of its module together, so one table holds the cards of
 * every data shape.
 */
export interface BubbleCardEntry {
  kind: string
  replaces?: true
  owner: BubbleCardOwner
  example?: BubblePart
  /** The view of a part, or `undefined` when the card cannot draw it, and the part shows its text. */
  draw: (part: BubblePart, place: BubblePartPlace) => BubbleCardView | undefined
}

/** One kind of the table: the card that draws it, and the cards that it took over, oldest first. */
export interface BubbleCardKind {
  kind: string
  card: BubbleCardEntry
  under: readonly BubbleCardEntry[]
}

export function defineBubbleCard<TData>(card: BubbleCard<TData>): BubbleCardEntry {
  return {
    kind: card.kind,
    replaces: card.replaces,
    owner: card.owner ?? officialOwner,
    example: card.example && { kind: card.kind, ...card.example },
    draw: (part, place) => {
      const parsed = safeParse(card.schema, part.data)
      return parsed.success ? { component: card.component, props: { data: parsed.output, place } } : undefined
    },
  }
}

/**
 * The card table of the chat. Each kind has a stack of cards, and the newest card draws. A card that takes over a kind
 * goes on top, and withdrawing it shows the card under it again. The stacks are reactive, so the bubbles that show a
 * kind draw again when its card changes.
 */
export class BubbleCards {
  private readonly stacks = shallowReactive(new Map<string, readonly BubbleCardEntry[]>())

  /**
   * Registers a card and returns the function that withdraws it.
   *
   * @throws {Error} When the kind has a card and the new card does not set `replaces`.
   */
  use(card: BubbleCardEntry): () => void {
    const stack = this.stacks.get(card.kind)
    if (stack?.length && !card.replaces)
      throw new Error(`The kind "${card.kind}" has a card. A card that takes it over sets \`replaces: true\`.`)
    this.stacks.set(card.kind, [...(stack ?? []), card])

    return () => {
      const rest = this.stacks.get(card.kind)?.filter(other => other !== card)
      if (rest?.length)
        this.stacks.set(card.kind, rest)
      else
        this.stacks.delete(card.kind)
    }
  }

  cardOf(kind: string): BubbleCardEntry | undefined {
    return this.stacks.get(kind)?.at(-1)
  }

  /** Every kind that has a card, in the order of its first registration. */
  kinds(): BubbleCardKind[] {
    return [...this.stacks].flatMap(([kind, stack]) => {
      const card = stack.at(-1)
      return card ? [{ kind, card, under: stack.slice(0, -1) }] : []
    })
  }
}
