import type { MaybeRefOrGetter } from 'vue'

import { usePreferredReducedMotion } from '@vueuse/core'
import { computed, toValue, watch } from 'vue'

/** In milliseconds. */
export const MOVE_DURATION = 300

/** The timing of a move. It matches `AnimatedHeight`, so the rows and the height of the list land together. */
export const MOVE_TIMING: KeyframeAnimationOptions = { duration: MOVE_DURATION, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }

/** The class of a row while it leaves. `useListReorderMotion` does not move such a row. */
const LIST_ROW_LEAVING_CLASS = 'list-row-leaving'

/** The timing of an item that comes. It starts after the items that stay start to move. */
const ENTER_TIMING = 'duration-240 delay-70 motion-reduce:transition-none'
/** The timing of an item that goes. */
const LEAVE_TIMING = 'duration-160 motion-reduce:transition-none'

/**
 * The enter and leave classes of the rows, for the `TransitionGroup` of a list with `useListReorderMotion`.
 *
 * A new row fades in where it lands, after the rows that stay start to move. A row that leaves leaves the flow at once
 * and fades where it was. Bind `holdLeavingItem` to the `before-leave` event, so the row keeps its place.
 */
export const LIST_ROW_TRANSITION = {
  enterActiveClass: `transition-[opacity,transform] ease-[cubic-bezier(0.16,1,0.3,1)] ${ENTER_TIMING}`,
  enterFromClass: 'opacity-0 translate-y-1.5',
  leaveActiveClass: `${LIST_ROW_LEAVING_CLASS} absolute inset-x-0 pointer-events-none transition-opacity ease-in ${LEAVE_TIMING}`,
  leaveToClass: 'opacity-0',
}

/**
 * The enter and leave classes of items side by side, with `useListReorderMotion` on the `x` axis. An item only fades,
 * because the row that it joins or leaves already has its height.
 */
export const LIST_ITEM_TRANSITION = {
  enterActiveClass: `transition-opacity ease-linear ${ENTER_TIMING}`,
  enterFromClass: 'opacity-0',
  leaveActiveClass: `${LIST_ROW_LEAVING_CLASS} absolute pointer-events-none transition-opacity ease-linear ${LEAVE_TIMING}`,
  leaveToClass: 'opacity-0',
}

/**
 * Slides the items of a keyed list from their old places to their new places when the order of the keys changes.
 *
 * Only a change of the order starts a move, so an update of item data moves nothing. A move starts from the place where
 * the item is at that moment, also in the middle of a move. An item that leaves keeps its place while it fades:
 * bind `holdLeavingItem` to the `before-leave` event of the `TransitionGroup`, with `LIST_ROW_TRANSITION`, or with
 * `LIST_ITEM_TRANSITION` for items side by side.
 *
 * NOTICE:
 * Items move by the Web Animations API, not by the move classes of `TransitionGroup`.
 * A store can update the items several times right after one action. On each update, `TransitionGroup` cancels the
 * running move and does not start it again, so the item jumps to its new place.
 * Source: `onUpdated` and `callPendingCbs` of `TransitionGroup` in `@vue/runtime-dom` 3.5.
 * Removal condition: `TransitionGroup` keeps or restarts a running move across repeated updates.
 */
export function useListReorderMotion(options: {
  list: MaybeRefOrGetter<HTMLElement | null | undefined>
  keys: MaybeRefOrGetter<readonly string[]>
  /** The key of an item element. An element without a key, for example an empty state, does not move. */
  keyOf: (item: HTMLElement) => string | undefined
  /**
   * The edge of the list that stays in place. Use `end` for a list that grows upward, for example above a composer.
   *
   * @default 'start'
   */
  anchor?: 'start' | 'end'
  /**
   * The direction in which the items follow each other. On `x`, the items stand side by side and close gaps to the start,
   * so `anchor` does not apply.
   *
   * @default 'y'
   */
  axis?: 'x' | 'y'
}) {
  const reducedMotion = usePreferredReducedMotion()
  const moves = new WeakMap<HTMLElement, Animation>()
  // The distance of each item from the edge that stays, before the update.
  let placesBefore = new Map<string, number>()
  const sideBySide = options.axis === 'x'
  const anchoredAtEnd = !sideBySide && options.anchor === 'end'

  /** The distance of an item from the edge that stays, in the layout. It leaves out a running move. */
  function layoutPlace(list: HTMLElement, item: HTMLElement) {
    if (sideBySide)
      return item.offsetLeft
    return anchoredAtEnd ? list.clientHeight - item.offsetTop - item.offsetHeight : item.offsetTop
  }

  // The same array while the order stays, so the watchers run only for a change of the order.
  const order = computed<readonly string[]>((previous) => {
    const next = toValue(options.keys)
    return previous && previous.length === next.length && previous.every((key, index) => key === next[index]) ? previous : next
  })

  function items(list: HTMLElement) {
    return [...list.children].filter((item): item is HTMLElement =>
      item instanceof HTMLElement && options.keyOf(item) !== undefined && !item.classList.contains(LIST_ROW_LEAVING_CLASS))
  }

  watch(order, () => {
    placesBefore = new Map()
    const list = toValue(options.list)
    if (!list)
      return
    const listBox = list.getBoundingClientRect()
    for (const item of items(list)) {
      const box = item.getBoundingClientRect()
      placesBefore.set(options.keyOf(item)!, sideBySide
        // The items of a row can scroll sideways. The layout place does not include the scroll.
        ? box.left - listBox.left + list.scrollLeft
        : anchoredAtEnd ? listBox.bottom - box.bottom : box.top - listBox.top)
    }
  }, { flush: 'pre' })

  watch(order, () => {
    const list = toValue(options.list)
    if (!list || reducedMotion.value === 'reduce')
      return
    for (const item of items(list)) {
      const before = placesBefore.get(options.keyOf(item)!)
      if (before === undefined)
        continue
      // The place before includes a running move. The layout place does not, so the new move starts where the item is.
      const after = layoutPlace(list, item)
      const offset = anchoredAtEnd ? after - before : before - after
      moves.get(item)?.cancel()
      if (Math.abs(offset) < 0.5)
        continue
      moves.set(item, item.animate([{ transform: `translate${sideBySide ? 'X' : 'Y'}(${offset}px)` }, { transform: 'none' }], MOVE_TIMING))
    }
  }, { flush: 'post' })

  /**
   * Keeps a leaving item at its place while it fades. The item leaves the flow at once, so the other items slide into
   * its place.
   *
   * Items that leave together leave the flow one after another. When the second one starts to leave, the first one is
   * already out of the flow, so its layout place is the place of the first one. Each item takes its place from before
   * the update instead. An item without that place, for example the empty state, takes its layout place.
   */
  function holdLeavingItem(element: Element) {
    const list = toValue(options.list)
    if (!(element instanceof HTMLElement) || !list)
      return
    const key = options.keyOf(element)
    // The place before includes a running move. The move stops, so the item fades at the place where it was.
    moves.get(element)?.cancel()
    const place = (key === undefined ? undefined : placesBefore.get(key)) ?? layoutPlace(list, element)
    element.style[sideBySide ? 'left' : anchoredAtEnd ? 'bottom' : 'top'] = `${place}px`
  }

  return { holdLeavingItem }
}
