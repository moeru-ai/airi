import type { Ref } from 'vue'

import type { ChatSendFlight } from './chat-send-flight'

import { useEventListener, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'

import { MOVE_TIMING } from './use-list-reorder-motion'

interface ChatHistoryScrollOptions<TMessage> {
  container: Readonly<Ref<HTMLElement | null>>
  /**
   * The element that holds the container and its scrollbar. A press in it outside the container lands on the
   * scrollbar. A container with a native scrollbar is its own scroll area: a press on the container itself, and not on
   * its content, lands on that scrollbar.
   */
  scrollArea?: Readonly<Ref<HTMLElement | null>>
  /** The message rows that the history renders now. */
  items: Readonly<Ref<HTMLElement[]>>
  messages: Readonly<Ref<TMessage[]>>
  getKey: (message: TMessage, index: number) => string | number
  /** Scrolls the history to its end, after the rows have their sizes. */
  scrollToTail: () => void
  /** Drops a scroll to the end that waits, because a hand moved the history in the meantime. */
  cancelScrollToTail?: () => void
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
  /** Carries a message that the owner sends from the composer into its bubble, when the bubble arrives at the tail. */
  sendFlight?: Readonly<Ref<ChatSendFlight | undefined>>
}

/** Sub-pixel layout changes, font swaps, and late content growth move the tail by up to this many pixels. */
const TAIL_TOLERANCE = 24
/** A position closer to the end than one pixel is the end itself. A held scrollbar follows the tail only there. */
const AT_END = 1

/** A history less than `TAIL_TOLERANCE` pixels from its end counts as at its newest message. */
export function isChatHistoryAtTail(container: HTMLElement) {
  return container.scrollTop + container.clientHeight >= container.scrollHeight - TAIL_TOLERANCE
}

/**
 * Keeps chat history scrolling aligned with the reader's current intent.
 *
 * A user scroll away from the tail disables automatic movement. A wheel, a touch,
 * a key, and a drag of the scrollbar are user scrolls. Layout changes and index
 * scrolls do not disable it. Pointer and focus on an older message, and a text
 * selection in the history, also block movement until that inspection ends.
 *
 * While the history follows its tail, a message that changes its height keeps the
 * end in view, for example a table that shows all its rows or questions that move
 * to a taller page.
 */
export function useChatHistoryScroll<TMessage>({
  container,
  scrollArea = shallowRef(null),
  items,
  messages,
  getKey,
  scrollToTail,
  cancelScrollToTail = () => {},
  tailInset,
  passive = shallowRef(false),
  hiddenBefore = shallowRef(0),
  sendFlight = shallowRef(undefined),
}: ChatHistoryScrollOptions<TMessage>) {
  let didRequestInitialScroll = false
  let hasUserScrollIntent = false
  let isFollowingConversation = true
  let isFollowingTail = true
  let isPointerOrFocusOnOlderMessage = false
  let isSelectingHistory = false
  /** Whether a hand holds the scrollbar. The hand then sets the position, and the follow keeps only the end itself. */
  let isDraggingScrollbar = false
  let previousContainer: HTMLElement | null = null
  let previousLastMessageKey: string | number | null = null
  /** How far the history was from its end at its last scroll or change of size. */
  let distanceFromEnd = 0
  /** The height of the content at its last scroll or change of size, so a change of size knows the height before it. */
  let lastScrollHeight = 0
  /** The scroll position that the history last read or wrote. */
  let knownScrollTop = 0
  /**
   * A new message at the followed tail whose first change of size has not come yet, with the message before it and
   * where that message was in the layout. The distance that message moves up in the layout is the rise.
   */
  let arrival: { before?: Element, top: number } | undefined
  /** Whether the history shows with no message, so its first message arrives rather than loads. */
  let showsEmptyHistory = false
  /** The rise of the messages after a new one arrives. */
  let rise: Animation | undefined
  const reducedMotion = usePreferredReducedMotion()

  const selectionDocument = computed(() => container.value?.ownerDocument)
  const containerWindow = computed(() => container.value?.ownerDocument.defaultView)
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

    // A scroll event comes a frame after its scroll, and content can grow in between, so its distance to the end can be
    // old. Without a hand, only a move toward the start that the content did not cause leaves the tail, such as a jump
    // to an older message. A move toward the end and the clamp after the content shrank keep the follow as it is.
    const isMovedByHand = hasUserScrollIntent || isDraggingScrollbar
    const movedTowardStart = knownScrollTop - currentContainer.scrollTop
    const shrank = lastScrollHeight - currentContainer.scrollHeight
    knownScrollTop = currentContainer.scrollTop
    lastScrollHeight = currentContainer.scrollHeight
    // An event at the position that the history knows comes from a scroll of the history itself, a frame before. A wheel
    // or a touch that started after that scroll has not moved the history yet, so the follow stays as the hand set it.
    if (hasUserScrollIntent && !isDraggingScrollbar && movedTowardStart === 0)
      return
    if (!isMovedByHand && movedTowardStart < Math.max(0, shrank) + AT_END && !isChatHistoryAtTail(currentContainer))
      return
    distanceFromEnd = distanceToEnd(currentContainer)
    // Near the end, the follow pulls to the end while a held scrollbar or a gliding wheel moves the history a little
    // above it, and the two pull against each other in turns. So a hand that holds the scrollbar or moves toward the
    // start follows the tail only at the end itself. A hand that comes back follows near the end.
    const leavesByHand = isDraggingScrollbar || (isMovedByHand && movedTowardStart > 0)
    isFollowingTail = leavesByHand ? distanceFromEnd < AT_END : isChatHistoryAtTail(currentContainer)
    if (isFollowingTail) {
      isFollowingConversation = true
      hasUserScrollIntent = false
      if (!isSelectingHistory)
        isPointerOrFocusOnOlderMessage = false
      return
    }
    // The history left its end, for example by a jump to an older message, so a scroll to the end that still waits stops.
    cancelScrollToTail()
    if (isMovedByHand)
      isFollowingConversation = false
  }, { passive: true })

  /** A hand moves the history, so a scroll to the end that still waits would take that move away. */
  function markHandScroll() {
    hasUserScrollIntent = true
    cancelScrollToTail()
  }

  useEventListener(scrollArea, 'pointerdown', (event) => {
    if (!container.value || !(event.target instanceof Node))
      return
    // A container that is its own scroll area has a native scrollbar, and a press on the container itself lands on it.
    const isOnNativeScrollbar = scrollArea.value === container.value && event.target === container.value
    if (!isOnNativeScrollbar && container.value.contains(event.target))
      return
    isDraggingScrollbar = true
    markHandScroll()
  })

  // A release near the end returns to the tail, as after a wheel.
  function endScrollbarDrag() {
    if (!isDraggingScrollbar)
      return
    isDraggingScrollbar = false
    if (!container.value || !isChatHistoryAtTail(container.value))
      return
    isFollowingTail = true
    isFollowingConversation = true
    hasUserScrollIntent = false
  }
  useEventListener(containerWindow, ['pointerup', 'pointercancel', 'blur'], endScrollbarDrag)

  useEventListener(container, 'touchmove', markHandScroll, { passive: true })
  /** Whether a scroll area between a target and the history, such as the output of a tool, can move by a wheel. */
  function scrollsInsideMessage(target: EventTarget | null, deltaY: number) {
    for (let element = target instanceof Element ? target : null; element && element !== container.value; element = element.parentElement) {
      const canMove = deltaY < 0
        ? element.scrollTop > 0
        : element.scrollTop + element.clientHeight < element.scrollHeight - AT_END
      if (!canMove)
        continue
      const { overflowY } = getComputedStyle(element)
      if (overflowY === 'auto' || overflowY === 'scroll')
        return true
    }
    return false
  }

  // A wheel toward the start leaves the tail before its first scroll, so no follow cuts its glide short and no new
  // chunk starts another scroll to the end. A history that cannot move up stays at its tail. A scroll area inside a
  // message takes a wheel that it can follow, and the history stays. A sideways swipe, for example over a wide table,
  // leaves the tail only by the scroll that it causes.
  useEventListener(container, 'wheel', (event) => {
    if (event.deltaY === 0 || scrollsInsideMessage(event.target, event.deltaY))
      return
    markHandScroll()
    if (event.deltaY < 0 && -event.deltaY > Math.abs(event.deltaX) && (container.value?.scrollTop ?? 0) > 0) {
      isFollowingTail = false
      isFollowingConversation = false
    }
  }, { passive: true })

  /** Scrolls to the end, and follows it. The scroll event of that scroll can come after the end moved again. */
  function followTail() {
    isFollowingTail = true
    distanceFromEnd = 0
    scrollToTail()
  }

  /** How far the rise that runs holds the content below its place now. */
  function runningRise() {
    if (!rise || !container.value?.firstElementChild)
      return 0
    const [, offset = '0'] = getComputedStyle(container.value.firstElementChild).translate.split(' ')
    return Number.parseFloat(offset) || 0
  }

  /** Where a message is in the layout, without the rise that runs. A rise moves it in every frame. */
  function layoutTop(element: Element) {
    return element.getBoundingClientRect().top - runningRise()
  }

  /**
   * Lets the messages rise into their new places after a new message arrives, as a sent bubble rises out of the
   * composer. The history is at its new place already, so the content starts as far lower as the new message is tall,
   * and moves up. A rise that runs goes on from where the content is.
   */
  function riseInto(distance: number) {
    if (!(container.value?.firstElementChild instanceof HTMLElement) || distance <= 0 || reducedMotion.value === 'reduce')
      return
    const running = runningRise()
    rise?.cancel()
    rise = container.value.firstElementChild.animate({ translate: [`0 ${distance + running}px`, '0 0'] }, MOVE_TIMING)
    sendFlight.value?.shift(distance)
  }

  // A followed tail keeps its distance from the end when a message changes its height, in the frame of that change,
  // before it paints. Virtua observes the rows first, so they have their new places here.
  useResizeObserver(items, () => {
    if (!container.value)
      return
    const isInspectingHistory = isPointerOrFocusOnOlderMessage || isSelectingHistory
    if (isDraggingScrollbar) {
      // The scrollbar moves the history in the pointer event, and its scroll event comes a frame later. So the distance
      // before this change comes from the position now, and the end stays in view only while the hand holds it there.
      const distanceBefore = lastScrollHeight - container.value.clientHeight - container.value.scrollTop
      if (distanceBefore < AT_END && !isInspectingHistory)
        container.value.scrollTop = container.value.scrollHeight - container.value.clientHeight
    }
    else if (isFollowingTail && isFollowingConversation && !isInspectingHistory) {
      container.value.scrollTop += distanceToEnd(container.value) - distanceFromEnd
      // The new message pushes the others up, by scroll or by the bottom alignment of a short history. The first message
      // has none before it, so it rises by its own height.
      if (arrival) {
        riseInto(arrival.before
          ? arrival.top - layoutTop(arrival.before)
          : items.value.at(-1)?.getBoundingClientRect().height ?? 0)
        sendFlight.value?.land(container.value, runningRise)
      }
    }
    arrival = undefined
    distanceFromEnd = distanceToEnd(container.value)
    lastScrollHeight = container.value.scrollHeight
    knownScrollTop = container.value.scrollTop
    // A message that flies to its bubble lands where the bubble is after this change.
    sendFlight.value?.track()
  })

  useEventListener(container, 'keydown', (event) => {
    if (['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' '].includes(event.key))
      markHandScroll()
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
  // A selection of text holds the history, also in the newest message, so the browser can scroll while the hand selects.
  useEventListener(selectionDocument, 'selectionchange', () => {
    const selection = selectionDocument.value?.getSelection()
    const messageItem = findMessageItem(selection?.anchorNode ?? null)
    isSelectingHistory = (!!messageItem && !selection?.isCollapsed) || isOlderMessageItem(messageItem)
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
        lastScrollHeight = currentContainer?.scrollHeight ?? 0
        knownScrollTop = currentContainer?.scrollTop ?? 0
        isPointerOrFocusOnOlderMessage = false
        isSelectingHistory = false
        showsEmptyHistory = false
      }

      const lastIndex = currentMessages.length - 1
      if (!currentContainer || lastIndex < 0) {
        previousLastMessageKey = null
        didRequestInitialScroll = false
        showsEmptyHistory = !!currentContainer
        return
      }

      const currentLastMessageKey = getKey(currentMessages[lastIndex], lastIndex)
      const previousKey = previousLastMessageKey
      previousLastMessageKey = currentLastMessageKey
      // The newest message before the change is gone, so the history shows other messages, such as another session that
      // was loaded before, or the history after a delete or a retry. The new messages replace the old ones in one frame,
      // and none of them arrives.
      const showsOtherMessages = previousKey != null && previousKey !== currentLastMessageKey
        && !currentMessages.some((message, index) => getKey(message, index) === previousKey)
      if (!didRequestInitialScroll || showsOtherMessages) {
        didRequestInitialScroll = true
        // The first message of an empty history that shows arrives, as any later one. A history that loads does not.
        arrival = showsEmptyHistory && currentMessages.length === 1 ? { top: 0 } : undefined
        showsEmptyHistory = false
        // A history that shows anew follows its end, also when the reader scrolled away in the history before it.
        isFollowingConversation = true
        hasUserScrollIntent = false
        isPointerOrFocusOnOlderMessage = false
        isSelectingHistory = false
        followTail()
        return
      }

      const isInspectingHistory = isPointerOrFocusOnOlderMessage || isSelectingHistory

      // A scroll to the tail runs a frame or two later, wherever the hand is then. While a hand holds the scrollbar, the
      // size observer keeps the end in the frame of the change instead.
      if (!isFollowingConversation || isInspectingHistory || isDraggingScrollbar) {
        // The bubble of a sent message arrives out of view, so its text has no place to fly to.
        if (previousKey !== currentLastMessageKey)
          sendFlight.value?.skipFlight()
        return
      }

      if (previousKey === currentLastMessageKey) {
        followTail()
        return
      }

      if (previousKey != null) {
        // The rows are in the DOM now, and the history has not moved yet.
        const rows = currentContainer.querySelectorAll('.chat-message-item')
        const before = rows.item(rows.length - 2) ?? undefined
        arrival = { before, top: before ? layoutTop(before) : 0 }
        followTail()
      }
    },
    { flush: 'post', immediate: true },
  )

  // Nobody can scroll or inspect a passive history, or a message that it
  // hides, and an older selection or pointer ends with no event that clears
  // its flag. The history returns to the tail, and the scroll listener
  // follows it again.
  function returnToTail() {
    isPointerOrFocusOnOlderMessage = false
    isSelectingHistory = false
    const lastIndex = messages.value.length - 1
    if (container.value && lastIndex >= 0)
      followTail()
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
