import type { InjectionKey, WritableComputedRef } from 'vue'

import { computed, inject, shallowReactive } from 'vue'

export type CardViewValue = string | number | boolean

/**
 * What the owner changed in the view of a card and what no message stores, by the place of the part in its card.
 * Examples are the open tab, and words in a field that are not sent yet.
 */
export interface CardView {
  /** `undefined` means that the owner did not change the value. */
  get: (place: string) => CardViewValue | undefined
  set: (place: string, value: CardViewValue) => void
}

/**
 * Gives the view of the card. A host that draws one card in several places provides it, so every place shows the card as
 * the owner left it. It is reactive, so a change in another place shows at once. Without a view, each part of the card
 * keeps its own value.
 */
export const cardViewKey: InjectionKey<() => CardView | undefined> = Symbol.for('airi:card-view')

/** The type of a value whose initial value is a literal, for example `number` for 0. */
type Widened<T extends CardViewValue> = T extends string ? string : T extends number ? number : boolean

/**
 * A value of the view of a card. It reads and writes the view of the host.
 *
 * @param place The place of the part in its card, from `drawCard`. Each part keeps one value.
 * @param initial The value before the owner changes it.
 */
export function useCardView<T extends CardViewValue>(place: string, initial: T): WritableComputedRef<Widened<T>> {
  const host = inject(cardViewKey, undefined)
  const own: CardView = shallowReactive(new Map<string, CardViewValue>())
  const view = () => host?.() ?? own
  const read = () => (view().get(place) ?? initial) as Widened<T>
  return computed({
    get: read,
    set: (value) => {
      // A row of pages scrolls to the page that another window chose, and then writes the page that it shows.
      if (value !== read())
        view().set(place, value)
    },
  })
}
