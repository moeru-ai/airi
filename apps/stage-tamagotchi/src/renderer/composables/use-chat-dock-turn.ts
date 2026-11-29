import { animate, createTimeline, cubicBezier } from 'animejs'
import { nextTick, onScopeDispose, shallowRef, watch } from 'vue'

/** How the dock of the message feed lies: across the top, or standing up at the side of the character. */
export interface ChatDockLayout {
  vertical: boolean
  /** Whether the character is on the left. A dock across the top mirrors, and a dock that stands up changes sides. */
  onLeft: boolean
}

interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Turns the dock of the message feed to a new layout.
 *
 * The dock has one element for both layouts, and its box, its buttons, and the space it takes change at once. A pill
 * with the same surface stands in for it during the change: the buttons fade, the pill shrinks into the bar of a closed
 * dock and goes to the new place, and the dock takes over there. A dock across the top opens out of the pill.
 *
 * State model:
 * - `layout` is the layout that the page renders. It changes in the middle of a turn, behind the pill.
 * - `standIn` is `true` while the pill shows instead of the dock.
 * - `open` overrides whether the dock is open during a turn, so no other animation of the dock runs. It is `undefined`
 *   outside a turn.
 *
 * One turn runs at a time. A layout that changes during a turn starts the next turn when it ends.
 */
export function useChatDockTurn(options: {
  /** The layout that the dock must have. `undefined` keeps the layout, for example while a drag holds the dock. */
  wanted: () => ChatDockLayout | undefined
  /** Whether the dock is on screen, so a change can be seen. Otherwise the layout changes at once. */
  visible: () => boolean
  dock: () => HTMLElement | undefined
  pill: () => HTMLElement | null
  items: (dock: HTMLElement) => HTMLElement[]
  /** The box of the bar of a closed dock, inside the dock, in the layout that the dock has. */
  bar: (dock: HTMLElement) => Box
  /** Brings the place of the dock up to date after its layout changed. */
  measure: (dock: HTMLElement) => Promise<void>
  /** The dock is at rest in its new layout. */
  onTurned: () => void
}) {
  const layout = shallowRef<ChatDockLayout>(options.wanted() ?? { vertical: true, onLeft: false })
  const standIn = shallowRef(false)
  const open = shallowRef<boolean>()
  let turning = false
  let disposed = false
  let running: { pause: () => unknown } | undefined

  /** The box of the dock in the coordinates of the pill. */
  function boxOf(dock: HTMLElement, pill: HTMLElement): Box {
    const box = dock.getBoundingClientRect()
    const origin = pill.offsetParent?.getBoundingClientRect()
    return { left: box.left - (origin?.left ?? 0), top: box.top - (origin?.top ?? 0), width: box.width, height: box.height }
  }

  function barBoxOf(dock: HTMLElement, pill: HTMLElement): Box {
    const { left, top } = boxOf(dock, pill)
    const bar = options.bar(dock)
    return { ...bar, left: left + bar.left, top: top + bar.top }
  }

  /** The box of what the dock shows now. Its clip leaves a part of it, also in the middle of an opening or closing. */
  function shownBox(dock: HTMLElement, pill: HTMLElement): Box {
    const { left, top, width, height } = boxOf(dock, pill)
    const insets = /^inset\(([^)]*)\)$/.exec(getComputedStyle(dock).clipPath)?.[1].split(' round ')[0].split(' ').map(inset => Number.parseFloat(inset))
    if (!insets?.length || !insets.every(inset => Number.isFinite(inset)))
      return { left, top, width, height }
    // CSS leaves out the insets that equal the opposite one. An open dock has negative insets for its focus rings.
    const [insetTop, insetRight = insetTop, insetBottom = insetTop, insetLeft = insetRight] = insets.map(inset => Math.max(inset, 0))
    return { left: left + insetLeft, top: top + insetTop, width: width - insetLeft - insetRight, height: height - insetTop - insetBottom }
  }

  function fade(items: HTMLElement[], opacity: number, duration: number) {
    return new Promise<void>((resolve) => {
      running = animate(items, { opacity, duration, ease: 'outQuad', onComplete: () => resolve() })
    })
  }

  function movePill(pill: HTMLElement, steps: { box: Box, duration: number, ease: string | ((time: number) => number) }[]) {
    return new Promise<void>((resolve) => {
      const timeline = createTimeline({ onComplete: () => resolve() })
      for (const { box, duration, ease } of steps)
        timeline.add(pill, { ...box, duration, ease })
      running = timeline
    })
  }

  async function turn(next: ChatDockLayout, dock: HTMLElement, pill: HTMLElement) {
    const wasVertical = layout.value.vertical
    const startBar = barBoxOf(dock, pill)
    const wasOpen = !wasVertical || shownBox(dock, pill).height > startBar.height
    open.value = wasOpen
    if (wasOpen)
      await fade(options.items(dock), 0, 80)

    const start = shownBox(dock, pill)
    Object.assign(pill.style, { left: `${start.left}px`, top: `${start.top}px`, width: `${start.width}px`, height: `${start.height}px` })
    standIn.value = true
    open.value = !next.vertical
    layout.value = next
    await nextTick()
    await options.measure(dock)

    const end = next.vertical ? barBoxOf(dock, pill) : boxOf(dock, pill)
    const ease = cubicBezier(0.32, 0.72, 0, 1)
    await movePill(pill, [
      // An open dock that stands up closes first. From a tall pill to a wide one, the pill would grow into a block.
      ...wasVertical && wasOpen ? [{ box: startBar, duration: 120, ease: 'inQuad' }] : [],
      { box: end, duration: 300, ease },
    ])
    const shown = !next.vertical && options.dock() === dock ? options.items(dock) : []
    // The buttons stay clear until their fade starts, which is a frame after the dock shows.
    shown.forEach(item => item.style.opacity = '0')
    standIn.value = false
    if (shown.length > 0) {
      await fade(shown, 1, 120)
      shown.forEach(item => item.style.removeProperty('opacity'))
    }
  }

  async function follow() {
    if (turning)
      return
    turning = true
    try {
      for (let next = options.wanted(); next; next = options.wanted()) {
        if (disposed || (next.vertical === layout.value.vertical && next.onLeft === layout.value.onLeft))
          break
        const dock = options.dock()
        const pill = options.pill()
        if (options.visible() && dock && pill)
          await turn(next, dock, pill)
        else
          layout.value = next
      }
    }
    finally {
      turning = false
      standIn.value = false
      open.value = undefined
      options.onTurned()
    }
  }

  watch(options.wanted, () => void follow(), { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    running?.pause()
  })

  return { layout, standIn, open }
}
