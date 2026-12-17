import type { K2DStagePlayer } from '../runtime/k2d-stage-player'
import type { Point, StageInteraction } from './interaction'

interface Press {
  id: number
  start: Point
  offset: Point
  delta?: Point
  hit?: StageInteraction['touch']
  checking: boolean
  released: boolean
}

function clientPoint(event: PointerEvent) {
  return { x: event.clientX, y: event.clientY }
}

export class ScenePointer {
  private press?: Press
  private readonly events = new AbortController()

  get pressed() {
    return !!this.press && !this.press.released
  }

  constructor(private readonly canvas: HTMLCanvasElement, readonly motion: StageInteraction) {
    const options = { signal: this.events.signal }
    canvas.addEventListener('pointerdown', this.down, options)
    canvas.addEventListener('pointerleave', this.leave, options)
    canvas.addEventListener('lostpointercapture', this.cancelPress, options)
    // A short click can end before the GPU returns the hit.
    window.addEventListener('pointermove', this.move, options)
    window.addEventListener('pointerup', this.up, options)
    window.addEventListener('pointercancel', this.cancelPress, options)
    window.addEventListener('blur', this.cancel, options)
    document.documentElement.addEventListener('pointerleave', this.leave, options)
  }

  private down = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || this.press)
      return
    this.press = {
      id: event.pointerId,
      start: clientPoint(event),
      offset: this.motion.offset,
      checking: false,
      released: false,
    }
  }

  private move = (event: PointerEvent) => {
    if (event.target === this.canvas && event.isPrimary)
      this.motion.cursor = clientPoint(event)
    const press = this.press
    if (!press || event.pointerId !== press.id || press.released)
      return
    const x = event.clientX - press.start.x
    const y = event.clientY - press.start.y
    if (press.delta || Math.hypot(x, y) >= 5) {
      press.delta = { x: press.offset.x + x, y: press.offset.y + y }
      if (press.hit)
        this.motion.drag = press.delta
    }
  }

  private up = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.id)
      return
    this.move(event)
    press.released = true
    if (press.hit)
      this.finish(press)
    if (event.pointerType === 'touch')
      this.leave()
  }

  private finish(press: Press) {
    if (!press.delta)
      this.motion.touch = press.hit
    this.clearPress()
    // Keep the last movement until one frame consumes it, even for a quick flick.
    this.motion.drag = press.delta
  }

  private clearPress() {
    const press = this.press
    this.press = undefined
    this.motion.drag = undefined
    if (press && this.canvas.hasPointerCapture(press.id))
      this.canvas.releasePointerCapture(press.id)
  }

  private cancelPress = (event: PointerEvent) => {
    if (event.pointerId === this.press?.id && !this.press.released)
      this.cancel()
  }

  private leave = () => {
    this.motion.cursor = undefined
  }

  private cancel = () => {
    this.clearPress()
    this.motion.cancel()
  }

  afterDraw(player: K2DStagePlayer) {
    const press = this.press
    if (!press)
      this.motion.drag = undefined
    if (!press || press.checking)
      return
    press.checking = true
    player.hitTest(press.start).then((hit) => {
      if (press !== this.press)
        return
      if (!hit) {
        this.clearPress()
        return
      }
      press.hit = hit
      if (press.released) {
        this.finish(press)
        return
      }
      this.canvas.setPointerCapture(press.id)
      this.motion.drag = press.delta
    }).catch(() => {
      if (press === this.press)
        this.clearPress()
    })
  }

  dispose() {
    this.events.abort()
    this.cancel()
  }
}
