import { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { nextTick } from 'vue'

/** Every part of one change starts and ends together, with the timing of an edge of `TransitionVertical`. */
export const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }

/** Room around a part for its shadow and its hover outline, which the edge must not cut above and below it. */
const ROOM = 8

/**
 * The motion of a surface that changes its state: one upright edge crosses it from the left to the right. The new state
 * is on the left of the edge, and the old state on its right, so no two texts lie on each other. A way back takes the
 * edge from the right to the left. A change that turns around takes the edge back from where it is.
 *
 * Each part that only one of the states has goes into a `Transition` with `:css="false"` and the two hooks. A part that
 * both states have stays outside, or has the same place in both. Every part takes its clip from its place on the
 * surface, so all of them show the one edge.
 *
 * @param surface The element that the edge crosses.
 * @param isBack Whether the current change is a way back.
 * @param motion The timing of the edge, read at each change. A surface that changes together with another part takes the
 * timing of that part.
 */
export function useSweep(surface: () => HTMLElement | null | undefined, isBack: () => boolean, motion = () => EDGE_MOTION) {
  const reducedMotion = usePreferredReducedMotion()
  const still = () => reducedMotion.value === 'reduce'

  /** The last way of the edge, as the places on the screen where it starts and ends. */
  let way: { from: number, to: number, animation?: Animation, fresh: boolean } | undefined

  /** The way of the edge for the current change. The parts of one update share it. */
  function wayOf(part: DOMRect) {
    if (way?.fresh)
      return way
    const area = surface()?.getBoundingClientRect() ?? part
    const [start, to] = isBack() ? [area.right, area.left] : [area.left, area.right]
    const progress = way?.animation?.effect?.getComputedTiming().progress
    const turns = way && typeof progress === 'number' && (way.to - way.from) * (to - start) < 0
    way = { from: turns ? way!.from + (way!.to - way!.from) * progress! : start, to, fresh: true }
    const current = way
    void nextTick(() => current.fresh = false)
    return way
  }

  /** Runs the edge over one part. `shows` is the side of the edge that the part is on. */
  function run(element: Element, shows: 'left' | 'right', done: () => void) {
    if (still())
      return done()
    const part = element.getBoundingClientRect()
    const edge = wayOf(part)
    element.getAnimations().forEach(animation => animation.cancel())
    const clipAt = (x: number) => {
      const hidden = Math.min(part.width, Math.max(0, shows === 'left' ? part.right - x : x - part.left))
      // At both ends of the part, the room outside it goes with the edge.
      const inset = hidden === 0 ? -ROOM : hidden === part.width ? part.width + ROOM : hidden
      return shows === 'left' ? `inset(-${ROOM}px ${inset}px -${ROOM}px -${ROOM}px)` : `inset(-${ROOM}px -${ROOM}px -${ROOM}px ${inset}px)`
    }
    const progressAt = (x: number) => Math.min(1, Math.max(0, (x - edge.from) / (edge.to - edge.from || 1)))
    // The part changes only while the edge is between its two sides.
    const frames = [edge.from, part.left, part.right, edge.to]
      .map(x => ({ offset: progressAt(x), clipPath: clipAt(Math.min(Math.max(edge.from, edge.to), Math.max(Math.min(edge.from, edge.to), x))) }))
      .sort((left, right) => left.offset - right.offset)
    const animation = element.animate(frames, motion())
    edge.animation = animation
    animation.finished.then(done, () => {})
  }

  return {
    still,
    /** The part comes with the new state. */
    enter: (element: Element, done: () => void) => run(element, isBack() ? 'right' : 'left', done),
    /** The part goes with the old state. */
    leave: (element: Element, done: () => void) => run(element, isBack() ? 'left' : 'right', done),
  }
}

/** The height of a layer by its content. The old layer under it can be higher and stretch it. */
function ownHeightOf(layer: HTMLElement | null | undefined) {
  if (!layer)
    return 0
  const { alignSelf } = layer.style
  layer.style.alignSelf = 'start'
  const height = layer.offsetHeight
  layer.style.alignSelf = alignSelf
  return height
}

/** Moves the bottom edge of `box` from its height of now to the height that the next update gives its content. */
export async function moveBottomEdge(box: HTMLElement | null | undefined, content: () => HTMLElement | null | undefined) {
  if (!box)
    return
  const from = box.offsetHeight
  await nextTick()
  box.getAnimations().forEach(animation => animation.cancel())
  const to = ownHeightOf(content())
  if (from !== to)
    box.animate([{ height: `${from}px` }, { height: `${to}px` }], EDGE_MOTION)
}
