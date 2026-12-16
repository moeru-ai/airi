import type { Ref } from 'vue'

import { useEventListener, useRafFn } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'

/**
 * The side drawer of the phone is the list of the chats, and it comes in from the start. It pushes the conversation
 * toward the end, as the list does in the chat panel of a wide screen, and the stage stays. The edge of the
 * conversation stays at the edge of the drawer.
 *
 * The drawer moves by itself, also under a finger, so the push reads its place in each frame. The loop stops when the
 * drawer rests where `open` puts it: at its whole width, or out of sight.
 */
export function useDrawerPush(options: {
  open: Ref<boolean>
  /** The content of the drawer, which slides in from the left edge. */
  drawer: () => HTMLElement | null | undefined
}) {
  const offset = shallowRef(0)
  /** A finger can drag the open drawer without a change of `open`, so the loop runs while it presses. */
  let pressed = false

  const { pause, resume } = useRafFn(() => {
    const box = options.drawer()?.getBoundingClientRect()
    // A finger can pull the open drawer a little past its place. The conversation stays under its edge there, so the
    // offset of the place at rest stays the largest.
    offset.value = box ? Math.min(box.right, box.width) : 0
    if (pressed)
      return
    // The drawer can start a few frames after `open` changes, so the loop waits for the place of the new state.
    const rests = options.open.value ? !!box && offset.value >= box.width : offset.value <= 0
    if (rests)
      pause()
  }, { immediate: false })

  watch(options.open, resume)
  useEventListener(window, 'pointerdown', () => {
    if (!options.open.value)
      return
    pressed = true
    resume()
  }, { capture: true, passive: true })
  useEventListener(window, ['pointerup', 'pointercancel'], () => {
    pressed = false
  }, { capture: true, passive: true })

  const style = computed(() => offset.value > 0 ? { transform: `translateX(${offset.value}px)` } : undefined)

  return { style }
}
