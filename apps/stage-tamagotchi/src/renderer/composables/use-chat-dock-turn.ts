import { animate, createTimeline, cubicBezier } from 'animejs'
import { nextTick, onScopeDispose, shallowRef, watch } from 'vue'

/**
 * Where the buttons of the chat are. The panel has them in an island at its top. The message feed has them in its dock,
 * which lies across the top or stands up at the side of the character.
 */
export interface ChatDockLayout {
  feed: boolean
  vertical: boolean
  /** Whether the character is on the left. A dock across the top mirrors, and a dock that stands up changes sides. */
  onLeft: boolean
}

/** A box in the coordinates of the page. */
export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** The time and the curve of a turn. The panel moves with the pill, so both use them. */
export const TURN = { duration: 340, ease: cubicBezier(0.32, 0.72, 0, 1) }

/** The curve of a turn, as CSS writes it. */
export const TURN_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)'

/** An open dock that stands up closes into its bar first, in this time in milliseconds. */
const CLOSE_DURATION = 120

/**
 * Turns the buttons of the chat from one layout to the next: between the panel and the message feed, between the two
 * layouts of the dock of the feed, and between the two sides of the character.
 *
 * Each layout has its own box and buttons, and they change at once. A pill with the same surface stands in for them
 * during the change, and carries copies of the buttons. A button that both layouts have travels with the pill, so the
 * pill is never blank. The other buttons fade on the way. A dock that stands up passes through the bar that it rests in.
 *
 * State model:
 * - `layout` is the layout that the page renders. It changes when a turn starts, behind the pill.
 * - `standIn` is `true` while the pill shows instead of the buttons.
 * - `open` overrides whether the dock of the feed is open during a turn, so no other animation of it runs. It is
 *   `undefined` outside a turn.
 *
 * One turn runs at a time. A layout that changes during a turn starts the next turn when it ends.
 */
export function useChatDockTurn(options: {
  /** The layout that the dock must have. `undefined` keeps the layout, for example while a drag holds the dock. */
  wanted: () => ChatDockLayout | undefined
  /** Whether the buttons are on screen, so a change can be seen. Otherwise the layout changes at once. */
  visible: () => boolean
  /** The island of the panel or the dock of the feed, as the layout says. */
  dock: (layout: ChatDockLayout) => HTMLElement | undefined
  pill: () => HTMLElement | null
  /** The layer that holds the pill and the copies of the buttons. It covers the page and takes no pointer. */
  stage: () => HTMLElement | null
  /** The buttons that a layout shows. Two layouts share the buttons with the same label. */
  items: (layout: ChatDockLayout) => HTMLElement[]
  /** The surface of an island that only this layout has, beside the one that the pill stands in for. It fades. */
  surface: (layout: ChatDockLayout) => HTMLElement | undefined
  /** The box of the bar of a closed dock, inside the dock, in the layout that the dock has. */
  bar: (dock: HTMLElement) => Box
  /** Brings the place of the dock up to date after its layout changed. */
  measure: (dock: HTMLElement) => Promise<void>
  /** The panel around the chat. A turn between the panel and the feed moves it with the pill. */
  shell: {
    /** Keeps the panel on screen while the layout changes to the feed or to the panel. */
    hold: (feed: boolean) => void
    /**
     * Takes the panel into the pill, which goes to `pill`, or brings it out of the pill, which starts at `pill`. The panel
     * goes to its start at once, and leaves when `ready` resolves.
     */
    move: (direction: 'away' | 'back', pill: Box, ready: Promise<void>) => Promise<void>
    release: () => void
  }
  /** The buttons are at rest in their new layout. */
  onTurned: () => void
}) {
  const layout = shallowRef<ChatDockLayout>(options.wanted() ?? { feed: false, vertical: true, onLeft: false })
  const standIn = shallowRef(false)
  const open = shallowRef<boolean>()
  let turning = false
  let disposed = false
  let running: { pause: () => unknown }[] = []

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

  /** Runs an animation to its end. A turn that the page leaves stops it. */
  function run(target: HTMLElement, parameters: Parameters<typeof animate>[1]) {
    return new Promise<void>((resolve) => {
      running.push(animate(target, { ...parameters, onComplete: () => resolve() }))
    })
  }

  function movePill(pill: HTMLElement, steps: { box: Box, duration: number, ease: string | ((time: number) => number) }[]) {
    return new Promise<void>((resolve) => {
      const timeline = createTimeline({ onComplete: () => resolve() })
      for (const { box, duration, ease } of steps)
        timeline.add(pill, { ...box, duration, ease })
      running.push(timeline)
    })
  }

  /** Resolves once the page has painted what it shows now. The icons of a new element can miss its first frame. */
  function painted() {
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }

  /** Copies a button, or the bare surface of an island, for the layer of the pill. */
  function copyOf(item: HTMLElement, stage: HTMLElement, deep = true) {
    const box = boxOf(item, stage)
    const copy = item.cloneNode(deep) as HTMLElement
    // The transitions of the button would run after each step of the turn.
    Object.assign(copy.style, { transition: 'none', position: 'absolute', margin: '0', left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` })
    return { box, copy }
  }

  const labelOf = (item: HTMLElement) => item.getAttribute('aria-label')

  /** Whether a layout has the dock that stands up. It rests as a bar. */
  const standsUp = (at: ChatDockLayout) => at.feed && at.vertical

  async function turn(next: ChatDockLayout, from: HTMLElement, pill: HTMLElement, stage: HTMLElement) {
    const startBar = standsUp(layout.value) ? barBoxOf(from, pill) : undefined
    const start = shownBox(from, pill)
    const wasOpen = !startBar || start.height > startBar.height
    // The bar of a closed dock shows no buttons.
    const before = wasOpen ? options.items(layout.value).map(item => ({ label: labelOf(item), ...copyOf(item, stage) })) : []
    const oldSurface = options.surface(layout.value)
    const surfaceBefore = oldSurface && copyOf(oldSurface, stage, false).copy
    const switches = next.feed !== layout.value.feed
    Object.assign(pill.style, { left: `${start.left}px`, top: `${start.top}px`, width: `${start.width}px`, height: `${start.height}px` })
    stage.append(...surfaceBefore ? [surfaceBefore] : [], ...before.map(({ copy }) => copy))
    await painted()
    if (switches)
      options.shell.hold(next.feed)
    standIn.value = true
    open.value = !standsUp(next)
    layout.value = next
    try {
      await nextTick()
      const to = options.dock(next)
      if (!to)
        return
      if (next.feed)
        await options.measure(to)

      const end = standsUp(next) ? barBoxOf(to, pill) : boxOf(to, pill)
      const after = standsUp(next) ? [] : options.items(next).map(item => ({ label: labelOf(item), color: getComputedStyle(item).color, ...copyOf(item, stage) }))
      const newSurface = options.surface(next)
      // The panel starts at the end of its way below, so the boxes at rest are read before it.
      const surfaceAfter = newSurface && copyOf(newSurface, stage, false).copy
      const closing = startBar !== undefined && wasOpen
      // What only the new layout has comes in while the pill still grows, so no part of the pill stays blank.
      const fadeIn = { opacity: 1, duration: 160, delay: 80 + (closing ? CLOSE_DURATION : 0), ease: 'linear' } as const
      const travelling = closing ? [] : after.filter(({ label }) => label !== null && before.some(item => item.label === label))
      const arriving = after.filter(({ label, box }) => {
        const source = travelling.some(item => item.label === label) ? before.find(item => item.label === label) : undefined
        // A button with a name, such as that of the conversation, has another shape in each layout, so it fades.
        return !source || box.width > box.height * 1.5 || source.box.width > source.box.height * 1.5
      })
      const incoming = [...surfaceAfter ? [surfaceAfter] : [], ...arriving.map(({ copy }) => copy)]
      for (const copy of incoming)
        copy.style.opacity = '0'
      stage.append(...incoming)

      // The first frame of the new layout takes long. An animation that starts before it skips its beginning.
      const ready = painted()
      const shellMove = switches ? options.shell.move(next.feed ? 'away' : 'back', next.feed ? end : start, ready) : undefined
      await ready
      const moves = [
        movePill(pill, [
          // An open dock that stands up closes first. From a tall pill to a wide one, the pill would grow into a block.
          ...closing ? [{ box: startBar, duration: CLOSE_DURATION, ease: 'inQuad' }] : [],
          { box: end, ...TURN },
        ]),
        shellMove,
        ...incoming.map(copy => run(copy, fadeIn)),
      ]
      if (surfaceBefore)
        moves.push(run(surfaceBefore, { opacity: 0, duration: 140, ease: 'linear' }))
      for (const { label, box, copy } of before) {
        const place = travelling.find(item => item.label === label)
        // The two colors can have different notations. The browser blends them, and an animation blends their numbers.
        if (place)
          Object.assign(copy.style, { transition: `color ${TURN.duration}ms linear`, color: place.color })
        // The copy keeps its size and scales, so its icon keeps its place in it.
        moves.push(place
          ? run(copy, {
              left: place.box.left + (place.box.width - box.width) / 2,
              top: place.box.top + (place.box.height - box.height) / 2,
              ...box.width > box.height * 1.5 || place.box.width > place.box.height * 1.5
                ? { opacity: { to: 0, duration: 120, ease: 'linear' } }
                : { scale: place.box.height / box.height },
              ...TURN,
            })
          : run(copy, { opacity: 0, duration: 80, ease: 'linear' }))
      }
      await Promise.all(moves)
    }
    finally {
      standIn.value = false
      await painted()
      stage.querySelectorAll(':scope > :not([data-pill])').forEach(copy => copy.remove())
    }
  }

  async function follow() {
    if (turning)
      return
    turning = true
    try {
      for (let next = options.wanted(); next; next = options.wanted()) {
        const current = layout.value
        if (disposed || (next.feed === current.feed && next.vertical === current.vertical && next.onLeft === current.onLeft))
          break
        const from = options.dock(current)
        const pill = options.pill()
        const stage = options.stage()
        // The island of the panel has one layout, so only the feed turns.
        if ((current.feed || next.feed) && options.visible() && from && pill && stage)
          await turn(next, from, pill, stage)
        else
          layout.value = next
      }
    }
    finally {
      turning = false
      standIn.value = false
      open.value = undefined
      running = []
      options.shell.release()
      options.onTurned()
    }
  }

  watch(options.wanted, () => void follow(), { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    running.forEach(animation => animation.pause())
  })

  return { layout, standIn, open }
}
