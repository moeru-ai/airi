import type { InjectionKey, WritableComputedRef } from 'vue'

import { computed, inject, shallowReactive } from 'vue'

export type CardViewValue = string | number | boolean

/**
 * What the owner changed in the view of a card and what no message stores, by the place of the part in its card.
 * Examples are the open tab, and words in a field that are not sent yet.
 */
export type CardViewState = Map<string, CardViewValue>

/**
 * Gives the view of the card. A host that draws one card in several places provides it, so the card shows in the next
 * place as the owner left it. The function and its map are reactive, so a view that comes after the card shows at once.
 * Without a host, each part of a card keeps its own value.
 */
export const cardViewKey: InjectionKey<() => CardViewState> = Symbol.for('airi:card-view')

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
  const own: CardViewState = shallowReactive(new Map())
  const view = () => host?.() ?? own
  return computed({
    get: () => (view().get(place) ?? initial) as Widened<T>,
    set: value => view().set(place, value),
  })
}
