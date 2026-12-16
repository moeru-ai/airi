import type { FunctionalComponent, VNodeChild } from 'vue'

/** Draws a part that the catalog already drew, so a part with its own state can place the parts nested in it. */
export const DrawnNode: FunctionalComponent<{ node: VNodeChild }> = props => props.node
