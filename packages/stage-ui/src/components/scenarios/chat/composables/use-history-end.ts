import type { Ref } from 'vue'

import { useEventListener, useResizeObserver } from '@vueuse/core'
import { computed, onMounted } from 'vue'

import { isChatHistoryAtTail } from './use-chat-history-scroll'

/** The nearest element above `element` that scrolls up and down. In a chat, this is the history. */
function historyOf(element: HTMLElement | null | undefined) {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent)
    if (overflowY === 'auto' || overflowY === 'scroll')
      return parent
  }
  return undefined
}

/**
 * Keeps the end of the chat history in view while `target`, a part of a message, changes its height.
 *
 * Use when a control in the newest message makes the message taller, and its end holds what comes next, such as the
 * send button under questions.
 *
 * - The history keeps its end only while it shows its end. A reader who scrolls away takes the history over.
 * - A change of the size reaches the history in the frame of that change, before it paints, as in `useChatShell` of
 *   stage-tamagotchi. So the message and the history move together. This observer is younger than the observers of the
 *   virtualizer, so the rows have their new places when it runs.
 */
export function useHistoryEnd(target: Readonly<Ref<HTMLElement | null | undefined>>) {
  const history = computed(() => historyOf(target.value))
  const distanceToEnd = (element: HTMLElement) => element.scrollHeight - element.clientHeight - element.scrollTop
  /** How far the history was from its end before the change. Nothing when it did not show its end. */
  let fromEnd: number | undefined

  function measure() {
    const element = history.value
    fromEnd = element && isChatHistoryAtTail(element) ? distanceToEnd(element) : undefined
  }

  useEventListener(history, 'scroll', measure, { passive: true })
  useResizeObserver(target, () => {
    const element = history.value
    if (element && fromEnd !== undefined)
      element.scrollTop += distanceToEnd(element) - fromEnd
    measure()
  })
  onMounted(measure)
}
