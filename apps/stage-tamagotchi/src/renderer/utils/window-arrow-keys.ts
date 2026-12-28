/** A path of the hand in screen pixels. */
export interface WindowDelta {
  deltaX: number
  deltaY: number
}

/** The step of an arrow key, in screen pixels. With Shift, a key takes four steps. */
const STEP = 16

/** Moves or resizes a window from the arrow keys, as a pointer drag does. `apply` gets the step of the key. */
export function handleArrowKey(event: KeyboardEvent, apply: (delta: WindowDelta) => unknown) {
  const step = event.shiftKey ? STEP * 4 : STEP
  const deltas: Record<string, WindowDelta> = {
    ArrowLeft: { deltaX: -step, deltaY: 0 },
    ArrowRight: { deltaX: step, deltaY: 0 },
    ArrowUp: { deltaX: 0, deltaY: -step },
    ArrowDown: { deltaX: 0, deltaY: step },
  }
  const delta = deltas[event.key]
  if (!delta)
    return

  event.preventDefault()
  void apply(delta)
}
