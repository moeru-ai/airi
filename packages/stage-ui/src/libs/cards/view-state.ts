import type { InjectionKey, ShallowRef } from 'vue'

import { inject, shallowRef, watch } from 'vue'

export type CardViewValue = string | number | boolean

/**
 * What the owner changed in the view of a card and what no message stores, by the place of the part in its card.
 * Examples are the open tab, and words in a field that are not sent yet.
 */
export type CardViewState = Map<string, CardViewValue>

/**
 * Gives the view of the card that mounts now. A host that draws one card in several places provides it, so the card
 * shows in the next place as the owner left it. Without a host, each part of a card keeps its own values.
 */
export const cardViewKey: InjectionKey<() => CardViewState> = Symbol.for('airi:card-view')

/** The type of a value whose initial value is a literal, for example `number` for 0. */
type Widened<T extends CardViewValue> = T extends string ? string : T extends number ? number : boolean

/**
 * A value of the view of a card. It starts from the view of the host, and writes each change into it.
 *
 * @param place The place of the part in its card, from `drawCard`. Each part keeps one value.
 * @param initial The value before the owner changes it.
 */
export function useCardView<T extends CardViewValue>(place: string, initial: T) {
  const view = inject(cardViewKey, undefined)?.()
  const value = shallowRef((view?.get(place) ?? initial) as Widened<T>) as ShallowRef<Widened<T>>
  watch(value, next => view?.set(place, next), { flush: 'sync' })
  return value
}
