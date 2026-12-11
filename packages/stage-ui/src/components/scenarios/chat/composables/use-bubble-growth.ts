import type { Ref } from 'vue'

import type { SettlingValue } from './settle-spring'

import { usePreferredReducedMotion, useRafFn, useResizeObserver } from '@vueuse/core'
import { watch } from 'vue'

import { stepSettle } from './settle-spring'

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

/** Half a pixel, one device pixel on a 2x screen. An edge that is closer to its place and moves less is at rest. */
const REST_DISTANCE = 0.5

function isAtRest(edge: SettlingValue, target: number, dt: number) {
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
  let width: SettlingValue = { position: 0, velocity: 0 }
  let height: SettlingValue = { position: 0, velocity: 0 }

  function applySize(element: HTMLElement) {
    element.style.width = `${width.position}px`
    element.style.height = `${height.position}px`
    element.style.overflow = 'hidden'
  }

  function release(element: HTMLElement | null) {
    engaged = false
    if (!element)
      return
    element.style.width = ''
    element.style.height = ''
    element.style.overflow = ''
  }

  const { pause, resume } = useRafFn(({ delta }) => {
    const bubbleElement = bubble.value
    const contentElement = content.value
    if (!engaged || !bubbleElement || !contentElement) {
      pause()
      return
    }

    // The size is read in the frame, so a change that comes before the observer reports it still counts.
    const targetWidth = contentElement.offsetWidth
    const targetHeight = contentElement.offsetHeight
    const dt = delta / 1000
    width = stepSettle(width, targetWidth, dt)
    height = stepSettle(height, targetHeight, dt)
    if (isAtRest(width, targetWidth, dt) && isAtRest(height, targetHeight, dt)) {
      width = { position: targetWidth, velocity: 0 }
      height = { position: targetHeight, velocity: 0 }
      pause()
      if (!growing.value) {
        release(bubbleElement)
        return
      }
    }
    applySize(bubbleElement)
  }, { immediate: false })

  // The bubble holds its size while the content grows, so a new chunk never reaches the layout before the edges move.
  function engage() {
    const bubbleElement = bubble.value
    const contentElement = content.value
    if (engaged || !bubbleElement || !contentElement || !growing.value || reducedMotion.value === 'reduce')
      return
    engaged = true
    const opens = opensEmpty()
    width = { position: opens ? 0 : contentElement.offsetWidth, velocity: 0 }
    height = { position: opens ? 0 : contentElement.offsetHeight, velocity: 0 }
    applySize(bubbleElement)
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
      release(bubble.value)
    }
  })
}
