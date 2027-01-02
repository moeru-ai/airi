import type { ChatPartCall } from '@proj-airi/core-agent'
import type { GenericSchema } from 'valibot'
import type { Component, InjectionKey, Ref } from 'vue'

import { safeParse } from 'valibot'
import { computed, inject, shallowReactive } from 'vue'

/**
 * One piece of a chat bubble that a card draws. The chat reads it from what a message stores: a slice of a reply, or a
 * content part of a sent message. See `docs/ai/adr/2026-12-15-bubble-cards.md`.
 */
export interface BubblePart {
  /** Names the part in its message. A stored shape of today gets an id from its position, for example `slice:2`. */
  id: string
  /** The card table finds the cards of the part by this name. */
  kind: string
  /** What the producer made, as JSON. The cards of the kind own its shape. */
  data: unknown
  /** What a card wrote back. A part without it shows its data as it was made. */
  state?: unknown
  /** The part as plain text. The bubble shows it when no card draws the part. */
  text: string
  /** True after the card said that its activity is over. */
  ended?: true
  /** The calls that the scripts of the card made. */
  calls?: ChatPartCall[]
}

/** The calls of a part whose card ran no script, as one value, so a view of it does not draw again. */
export const NO_CALLS: readonly ChatPartCall[] = Object.freeze([])

/** Where a part sits. The actions of a card go to this session, message, and part. */
export interface BubblePartPlace {
  /** @default the session that the chat shows when the part mounts */
  sessionId?: string
  /** The message that holds the part. A reply that streams now has none yet. */
  messageId?: string
  partId: string
}

/**
 * Resolvers of references to files that only this device holds. A reference is a prefix, a colon, and an id, for
 * example `gallery:<entryId>`. The module that owns the files registers the resolver of its prefix. A part stores the
 * reference, because the URL of a blob dies with its page.
 */
export class BubbleAssets {
  private readonly resolvers = shallowReactive(new Map<string, (id: string) => string | undefined>())

  /** Registers the resolver of a prefix and returns the function that withdraws it. */
  use(prefix: string, resolve: (id: string) => string | undefined): () => void {
    this.resolvers.set(prefix, resolve)
    return () => {
      if (this.resolvers.get(prefix) === resolve)
        this.resolvers.delete(prefix)
    }
  }

  /** Whether a resolver takes the reference. A string without a registered prefix is a URL or a chat asset. */
  handles(reference: string): boolean {
    return this.resolverOf(reference) !== undefined
  }

  /** The URL of a reference, or `undefined` while the file is not there. */
  resolve(reference: string): string | undefined {
    return this.resolverOf(reference)?.(reference.slice(reference.indexOf(':') + 1))
  }

  /** The resolver of the prefix of a reference. A reference without a prefix has none. */
  private resolverOf(reference: string): ((id: string) => string | undefined) | undefined {
    const colon = reference.indexOf(':')
    return colon > 0 ? this.resolvers.get(reference.slice(0, colon)) : undefined
  }
}

export const bubbleAssets = new BubbleAssets()

/**
 * What a card can do in the chat. The bubble gives each card the same context, and an official card has no other way
 * into the chat, so a card of an extension or a recipe can do all that an official card does.
 */
export interface BubbleCardContext {
  place: Readonly<Ref<Required<Pick<BubblePartPlace, 'sessionId'>> & BubblePartPlace>>
  /**
   * True after the owner writes after the reply, in an archived chat, and while a send runs. A preview is never
   * locked, so the owner can try its cards in Settings.
   */
  locked: Readonly<Ref<boolean>>
  /**
   * True in a preview, for example of a recipe in Settings. A preview keeps its state in the view and sends nothing.
   * A card that keeps state runs its events there and not in the chat. It turns false when an approval card that shows
   * the preview settles, and the card takes no more events then.
   */
  readonly preview: boolean
  /** Sends a message of the owner in the session of the part. Resolves whether the chat took it. */
  send: (text: string) => Promise<boolean>
  /** Stores the state and the text of the part. A reply that streams keeps them until the chat stores it. */
  update: (state: unknown, text: string) => Promise<void>
}

export const bubbleCardContextKey: InjectionKey<BubbleCardContext> = Symbol.for('airi:bubble-card-context')

/** A context that takes no action. A card that draws outside a bubble, for example in a story, gets it. */
const lockedContext: BubbleCardContext = {
  place: computed(() => ({ sessionId: '', partId: '' })),
  locked: computed(() => true),
  preview: false,
  send: async () => false,
  update: async () => {},
}

/** The context of the card that draws now. Outside a bubble, for example in a story, a card gets a locked context. */
export function useBubbleCardContext(): BubbleCardContext {
  return inject(bubbleCardContextKey, lockedContext)
}

/** The kind of the parts that a card of a recipe draws. The id keeps the kinds of two recipes apart. */
export function recipeCardKind(recipeId: string, name: string) {
  return `recipe/${recipeId}/${name}`
}

/**
 * The id of the recipe in a kind that {@link recipeCardKind} made, or an empty string for a kind of another card.
 *
 * @example
 * recipeIdOfCardKind('recipe/user:abc/board')
 * // => 'user:abc'
 */
export function recipeIdOfCardKind(kind: string) {
  return kind.startsWith('recipe/') ? kind.split('/')[1] ?? '' : ''
}

/** The registration that brings a card. The table records it, and the settings page names it on the card. */
export type BubbleCardOwner
  = | { type: 'official' }
    | { type: 'recipe', id: string }

const officialOwner: BubbleCardOwner = Object.freeze({ type: 'official' })

/** The card of one kind, as its module defines it. The component gets the data that passed the schema, and the state. */
export interface BubbleCard<TData> {
  kind: string
  /** Puts the card on top of a kind that has a card. Without it, the table refuses a kind that has a card. */
  replaces?: true
  /** A part whose data fails the schema falls to the card under this one. */
  schema: GenericSchema<unknown, TData>
  component: Component<{ data: TData, state: unknown }>
  /** @default the official owner */
  owner?: BubbleCardOwner
  /** The key of the translation that the bubble shows while a tool makes a part of the kind. */
  pendingKey?: string
  /** Puts the parts of the kind at the end of the reply, for example the questions that close it. */
  last?: true
  /** The card works on its own, so the owner can move it out of the chat into a window. See `card-windows.ts`. */
  standalone?: true
}

/** The component that draws a part, with its props. */
export interface BubbleCardView {
  component: Component
  props: Record<string, unknown>
}

/**
 * A card in the table. It keeps the schema and the component of its module together, so one table holds the cards of
 * every data shape.
 */
export interface BubbleCardEntry {
  kind: string
  replaces?: true
  owner: BubbleCardOwner
  pendingKey?: string
  last?: true
  standalone?: true
  /** The view of a part, or `undefined` when the card cannot draw it, and the part falls to the next card. */
  draw: (part: BubblePart) => BubbleCardView | undefined
}

const cardKeys = new WeakMap<BubbleCardEntry, number>()
let nextCardKey = 0

/** A key that stays with one card, so a view of a part mounts again when another card draws it. */
export function cardKeyOf(card: BubbleCardEntry): number {
  let key = cardKeys.get(card)
  if (key === undefined) {
    key = nextCardKey++
    cardKeys.set(card, key)
  }
  return key
}

export function defineBubbleCard<TData>(card: BubbleCard<TData>): BubbleCardEntry {
  return {
    kind: card.kind,
    replaces: card.replaces,
    owner: card.owner ?? officialOwner,
    pendingKey: card.pendingKey,
    last: card.last,
    standalone: card.standalone,
    draw: (part) => {
      const parsed = safeParse(card.schema, part.data)
      return parsed.success ? { component: card.component, props: { data: parsed.output, state: part.state } } : undefined
    },
  }
}

/**
 * The card table of the chat. Each kind has a stack of cards. A card that takes over a kind goes on top, and
 * withdrawing it uncovers the card under it. A part asks the cards from the top down, and the first one that draws it
 * wins. The stacks are reactive, so the bubbles that show a kind draw again when its stack changes.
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
    this.stacks.set(card.kind, [card, ...(stack ?? [])])

    return () => {
      const rest = this.stacks.get(card.kind)?.filter(other => other !== card)
      if (rest?.length)
        this.stacks.set(card.kind, rest)
      else
        this.stacks.delete(card.kind)
    }
  }

  /** The cards of a kind, from the top down. */
  stackOf(kind: string): readonly BubbleCardEntry[] {
    return this.stacks.get(kind) ?? []
  }
}
