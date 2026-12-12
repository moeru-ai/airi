import type { InjectionKey, Ref } from 'vue'

/**
 * A count that a layout raises to make every card body fold under it measure again, for example after the layout gave
 * the bodies new widths. Each body measures in the same call, so the layout reads the folded heights after the next render.
 */
export const cardBodyFoldMeasureKey: InjectionKey<Readonly<Ref<number>>> = Symbol('card-body-fold-measure')
