import type { Ref } from 'vue'

import { useEventListener, useResizeObserver } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'

interface ChatHistoryScrollOptions<TMessage> {
  container: Readonly<Ref<HTMLElement | null>>
  /** The message rows that the history renders now. */
  items: Readonly<Ref<HTMLElement[]>>
  messages: Readonly<Ref<TMessage[]>>
  getKey: (message: TMessage, index: number) => string | number
  scrollToIndex: (index: number, align: 'start' | 'end') => void
  /** Space that a floating composer covers at the end of the viewport. */
  tailInset: Readonly<Ref<number>>
  /**
   * `true` when nobody scrolls the history by hand, such as a feed that
   * passes every click through. The history returns to the tail when it
   * turns passive.
   */
  passive?: Readonly<Ref<boolean>>
  /**
   * Number of messages at the start that the history hides in place. When it
   * grows, only the newest messages stay readable, so the history returns to
   * the tail, as it does when it turns passive.
   */
  hiddenBefore?: Readonly<Ref<number>>
}

/** Sub-pixel layout changes, font swaps, and late content growth move the tail by up to this many pixels. */
const TAIL_TOLERANCE = 24

/** Whether a chat history is at its newest message. */
export function isChatHistoryAtTail(container: HTMLElement) {
  return container.scrollTop + container.clientHeight >= container.scrollHeight - TAIL_TOLERANCE
}

/**
 * Keeps chat history scrolling aligned with the reader's current intent.
 *
 * A user scroll away from the tail disables automatic movement. Layout changes
 * and index scrolls do not disable it. Pointer, focus, and selection on an older
 * message also block movement until that inspection ends.
 *
 * While the history follows its tail, a message that changes its height keeps the
 * end in view, for example a table that shows all its rows or questions that move
 * to a taller page.
 */
export function useChatHistoryScroll<TMessage>({
  container,
  items,
  messages,
  getKey,
  scrollToIndex,
  tailInset,
  passive = shallowRef(false),
  hiddenBefore = shallowRef(0),
}: ChatHistoryScrollOptions<TMessage>) {
  let didRequestInitialScroll = false
  let hasUserScrollIntent = false
  let isFollowingConversation = true
  let isFollowingTail = true
  let isPointerOrFocusOnOlderMessage = false
  let isSelectionInOlderMessage = false
  let previousContainer: HTMLElement | null = null
  let previousLastMessageKey: string | number | null = null
  /** How far the history was from its end at its last scroll or change of size. */
  let distanceFromEnd = 0

  const selectionDocument = computed(() => container.value?.ownerDocument)
  const distanceToEnd = (element: HTMLElement) => element.scrollHeight - element.clientHeight - element.scrollTop

  const findMessageItem = (target: EventTarget | Node | null) => {
    if (!(target instanceof Node))
      return null

    const currentContainer = container.value
    const element = target instanceof Element ? target : target.parentElement
    const messageItem = element?.closest<HTMLElement>('.chat-message-item') ?? null
    return messageItem && currentContainer?.contains(messageItem) ? messageItem : null
  }

  const isOlderMessageItem = (messageItem: HTMLElement | null) => {
    if (!messageItem || !isFollowingTail)
      return !!messageItem

    const messageItems = container.value?.querySelectorAll<HTMLElement>('.chat-message-item')
    return messageItem !== messageItems?.item((messageItems.length ?? 0) - 1)
  }

  useEventListener(container, 'scroll', () => {
    const currentContainer = container.value
    if (!currentContainer)
      return

    distanceFromEnd = distanceToEnd(currentContainer)
    isFollowingTail = isChatHistoryAtTail(currentContainer)
    if (isFollowingTail) {
      isFollowingConversation = true
      hasUserScrollIntent = false
      if (!isSelectionInOlderMessage)
        isPointerOrFocusOnOlderMessage = false
    }
    else if (hasUserScrollIntent) {
      isFollowingConversation = false
    }
  }, { passive: true })

  useEventListener(container, ['wheel', 'touchmove'], () => {
    hasUserScrollIntent = true
  }, { passive: true })

  // A followed tail keeps its distance from the end when a message changes its height, in the frame of that change,
  // before it paints. Virtua observes the rows first, so they have their new places here.
  useResizeObserver(items, () => {
    const currentContainer = container.value
    if (!currentContainer)
      return
    const isInspectingHistory = isPointerOrFocusOnOlderMessage || isSelectionInOlderMessage
    if (isFollowingTail && isFollowingConversation && !isInspectingHistory)
      currentContainer.scrollTop += distanceToEnd(currentContainer) - distanceFromEnd
    distanceFromEnd = distanceToEnd(currentContainer)
  })

  useEventListener(container, 'keydown', (event) => {
    if (['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' '].includes(event.key))
      hasUserScrollIntent = true
  })

  useEventListener(container, 'pointerover', (event) => {
    isPointerOrFocusOnOlderMessage = isOlderMessageItem(findMessageItem(event.target))
  })
  useEventListener(container, 'pointerout', (event) => {
    isPointerOrFocusOnOlderMessage = isOlderMessageItem(findMessageItem(event.relatedTarget))
  })
  useEventListener(container, 'focusin', (event) => {
    isPointerOrFocusOnOlderMessage = isOlderMessageItem(findMessageItem(event.target))
  })
  useEventListener(container, 'focusout', (event) => {
    isPointerOrFocusOnOlderMessage = isOlderMessageItem(findMessageItem(event.relatedTarget))
  })
  useEventListener(selectionDocument, 'selectionchange', () => {
    const selection = selectionDocument.value?.getSelection()
    isSelectionInOlderMessage = isOlderMessageItem(findMessageItem(selection?.anchorNode ?? null))
  })

  watch(
    [container, messages, tailInset],
    ([currentContainer, currentMessages]) => {
      if (currentContainer !== previousContainer) {
        previousContainer = currentContainer
        previousLastMessageKey = null
        didRequestInitialScroll = false
        hasUserScrollIntent = false
        isFollowingConversation = true
        isFollowingTail = currentContainer ? isChatHistoryAtTail(currentContainer) : true
        distanceFromEnd = currentContainer ? distanceToEnd(currentContainer) : 0
        isPointerOrFocusOnOlderMessage = false
        isSelectionInOlderMessage = false
      }

      const lastIndex = currentMessages.length - 1
      if (!currentContainer || lastIndex < 0) {
        previousLastMessageKey = null
        didRequestInitialScroll = false
        return
      }

      const currentLastMessageKey = getKey(currentMessages[lastIndex], lastIndex)
      if (!didRequestInitialScroll) {
        didRequestInitialScroll = true
        previousLastMessageKey = currentLastMessageKey
        scrollToIndex(lastIndex, 'end')
        return
      }

      const previousKey = previousLastMessageKey
      previousLastMessageKey = currentLastMessageKey
      const isInspectingHistory = isPointerOrFocusOnOlderMessage || isSelectionInOlderMessage

      if (!isFollowingConversation || isInspectingHistory)
        return

      if (previousKey === currentLastMessageKey) {
        scrollToIndex(lastIndex, 'end')
        return
      }

      if (previousKey != null)
        scrollToIndex(lastIndex, 'end')
    },
    { flush: 'post', immediate: true },
  )

  // Nobody can scroll or inspect a passive history, or a message that it
  // hides, and an older selection or pointer ends with no event that clears
  // its flag. The history returns to the tail, and the scroll listener
  // follows it again.
  function returnToTail() {
    isPointerOrFocusOnOlderMessage = false
    isSelectionInOlderMessage = false
    const lastIndex = messages.value.length - 1
    if (container.value && lastIndex >= 0)
      scrollToIndex(lastIndex, 'end')
  }

  watch(passive, (isPassive) => {
    if (isPassive)
      returnToTail()
  }, { flush: 'post' })
  watch(hiddenBefore, (hidden, previous) => {
    if (hidden > previous)
      returnToTail()
  }, { flush: 'post' })
}
