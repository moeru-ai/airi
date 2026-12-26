import { useTimeoutFn } from '@vueuse/core'
import { shallowRef } from 'vue'

export interface UseHoverMenuOptions {
  /**
   * Hovering the trigger this long opens the menu. A shorter pass over the trigger does nothing.
   * @default 600
   */
  openDelayMs?: number
  /**
   * The menu closes after the pointer leaves the trigger and the menu for this long.
   * @default 300
   */
  closeDelayMs?: number
  /** Returns false while the menu must stay closed, for example while a recording runs. */
  enabled?: () => boolean
}

/**
 * Opens a menu on a trigger that keeps its own click, such as a send or record button.
 *
 * The trigger reports pointer moves and leaves, and the menu content reports pointer enters and leaves. The menu opens
 * after a hover delay, or at once through `openNow` for a right-click or a key. It closes shortly after the pointer
 * leaves both. A trigger that appears under a still pointer opens nothing until the pointer moves. For example, a press
 * on the stop button leaves the send button under the pointer.
 *
 * Use when:
 * - A composer button acts on click and offers its settings on hover
 */
export function useHoverMenu(options: UseHoverMenuOptions = {}) {
  const open = shallowRef(false)
  const enabled = options.enabled ?? (() => true)
  const opening = useTimeoutFn(() => {
    if (enabled())
      open.value = true
  }, options.openDelayMs ?? 600, { immediate: false })
  const closing = useTimeoutFn(() => open.value = false, options.closeDelayMs ?? 300, { immediate: false })

  function enter() {
    closing.stop()
    // Each move over the trigger calls this, and the delay counts from the first one.
    if (!open.value && !opening.isPending.value)
      opening.start()
  }

  function leave() {
    opening.stop()
    if (open.value)
      closing.start()
  }

  function openNow() {
    opening.stop()
    if (enabled())
      open.value = true
  }

  function close() {
    opening.stop()
    closing.stop()
    open.value = false
  }

  return {
    open,
    /** Bind to pointermove of the trigger and to pointerenter of the menu content. */
    enter,
    /** Bind to pointerleave of the trigger and of the menu content. */
    leave,
    openNow,
    close,
  }
}
