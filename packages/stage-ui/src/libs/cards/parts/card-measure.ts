import type { InjectionKey, Ref } from 'vue'

/**
 * A count that a layout raises after it gives its cards new widths. Every part whose size follows its width, for example
 * a folded body or a value that shrinks to fit, measures again in the same call, so the layout reads the new heights
 * after the next render.
 */
export const cardMeasureKey: InjectionKey<Readonly<Ref<number>>> = Symbol('card-measure')
