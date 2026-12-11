import type { SpringState } from '@proj-airi/ui'
import type { Ref } from 'vue'

import { stepCriticalSpring } from '@proj-airi/ui'
import { usePreferredReducedMotion, useRafFn, useResizeObserver } from '@vueuse/core'
import { watch } from 'vue'

import { REST_DISTANCE, SETTLE_OMEGA } from './settle-spring'

interface BubbleGrowthOptions {
  /** The bubble. Its end edge and its bottom edge move, and it clips the content that it does not show yet. */
  bubble: Readonly<Ref<HTMLElement | null>>
  /** The content of the bubble. It keeps its own size, so the text stays in its final place while the edges move. */
  content: Readonly<Ref<HTMLElement | null>>
  /** Whether the content grows now, as a reply that streams. After it stops, the edges settle and let go. */
  growing: Readonly<Ref<boolean>>
  /** Whether the bubble opens from nothing when it shows, as a new reply does. A reply that loads shows whole. */
  opensEmpty: () => boolean
}

function isAtRest(edge: SpringState, target: number, dt: number) {
  return Math.abs(edge.position - target) < REST_DISTANCE && Math.abs(edge.velocity * dt) < REST_DISTANCE
}

/**
 * Lets a bubble follow the size of content that grows in bursts, such as a reply that streams.
 *
 * Text arrives in chunks, and the start of a reply can bring many lines in one frame. The edges of the bubble follow
 * the size of the content on a critically damped spring: they start at rest, trail the content, and never pass it. The
 * content keeps its place, so the moving edges reveal it. The height is a layout size, so the history keeps its end in
 * view in the same frame, and the messages above move with the edge.
 */
export function useBubbleGrowth({ bubble, content, growing, opensEmpty }: BubbleGrowthOptions) {
  const reducedMotion = usePreferredReducedMotion()
  let engaged = false
  let width: SpringState = { position: 0, velocity: 0 }
  let height: SpringState = { position: 0, velocity: 0 }

  /**
   * While the bubble holds, it takes the size of the springs and clips the content that it does not show yet. When it
   * lets go, it takes the size of its content again.
   */
  function holdSize(element: HTMLElement, holds: boolean) {
    element.style.width = holds ? `${width.position}px` : ''
    element.style.height = holds ? `${height.position}px` : ''
    element.style.overflow = holds ? 'hidden' : ''
  }

  const { pause, resume } = useRafFn(({ delta }) => {
    if (!engaged || !bubble.value || !content.value) {
      pause()
      return
    }

    // The size is read in the frame, so a change that comes before the observer reports it still counts.
    const dt = delta / 1000
    width = stepCriticalSpring(width, content.value.offsetWidth, SETTLE_OMEGA, dt)
    height = stepCriticalSpring(height, content.value.offsetHeight, SETTLE_OMEGA, dt)
    if (isAtRest(width, content.value.offsetWidth, dt) && isAtRest(height, content.value.offsetHeight, dt)) {
      width = { position: content.value.offsetWidth, velocity: 0 }
      height = { position: content.value.offsetHeight, velocity: 0 }
      pause()
      if (!growing.value) {
        engaged = false
        holdSize(bubble.value, false)
        return
      }
    }
    holdSize(bubble.value, true)
  }, { immediate: false })

  // The bubble holds its size while the content grows, so a new chunk never reaches the layout before the edges move.
  function engage() {
    if (engaged || !bubble.value || !content.value || !growing.value || reducedMotion.value === 'reduce')
      return
    engaged = true
    const opens = opensEmpty()
    width = { position: opens ? 0 : content.value.offsetWidth, velocity: 0 }
    height = { position: opens ? 0 : content.value.offsetHeight, velocity: 0 }
    holdSize(bubble.value, true)
    resume()
  }

  watch([bubble, content], engage, { immediate: true, flush: 'post' })
  watch(growing, (isGrowing) => {
    if (isGrowing)
      engage()
    else if (engaged)
      resume()
  }, { flush: 'post' })

  useResizeObserver(content, () => {
    if (engaged)
      resume()
  })

  watch(reducedMotion, (preference) => {
    if (preference === 'reduce' && engaged) {
      pause()
      engaged = false
      if (bubble.value)
        holdSize(bubble.value, false)
    }
  })
}
