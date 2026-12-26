export { default as AnimatedContent, type AnimatedContentProps } from './animated-content.vue'
export { default as AnimatedHeight } from './animated-height.vue'
export { criticalSpringEasing, criticalSpringOmega, springEasing, stepCriticalSpring } from './spring'
export type { SpringState } from './spring'
export { default as TransitionBidirectional } from './transition-bidirectional.vue'
export {
  /**
   * @deprecated Use TransitionBidirectional instead
   */
  default as BidirectionalTransition,
} from './transition-bidirectional.vue'
export { default as TransitionBud } from './transition-bud.vue'
export { default as TransitionHorizontal } from './transition-horizontal.vue'
export { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING } from './transition-vertical-motion'
export { default as TransitionVertical } from './transition-vertical.vue'
