import type { K2DModel } from '../format/k2d-bundle'

const gain = { min: 0, max: 2, step: 0.05, initial: 1 }
const position = { min: -0.5, max: 0.5, step: 0.01, initial: 0 }

export const controls = {
  zoom: { min: 0.25, max: 3, step: 0.05, initial: 1 },
  x: position,
  y: position,
  opacity: { min: 0, max: 1, step: 0.01, initial: 1 },
  renderScale: { ...gain, min: 0.5, step: 0.1 },
  maxFps: { min: 0, max: 120, step: 1, initial: 0 },
  breath: gain,
  blink: gain,
  gaze: gain,
  head: gain,
  body: gain,
  lipSync: gain,
  hair: gain,
  inertia: gain,
  damping: { ...gain, min: 0.3 },
  cloth: gain,
  ribbon: gain,
  shadow: { min: 0, max: 26, step: 1, initial: 13 },
  softness: { min: 1, max: 8, step: 1, initial: 4 },
}

export type Setting = keyof typeof controls
export type K2DSettings = Record<Setting, number>
export type Overrides = Partial<K2DSettings>
export interface K2DSnapshot {
  defaults: K2DSettings
  unavailable: Setting[]
  layers: number
}

export const frameRates = [0, 30, 60, 90, 120]

export const fields = Object.keys(controls) as Setting[]

export function resolveSettings(overrides: Overrides = {}, shade?: K2DModel['fringeShade']) {
  const values = {} as K2DSettings
  for (const key of fields) {
    const { min, max, initial } = controls[key]
    const fallback = key === 'shadow' ? shade?.strength : key === 'softness' ? shade?.softness : undefined
    const value = overrides?.[key]
    const safe = typeof value === 'number' && Number.isFinite(value) ? value : fallback ?? initial
    values[key] = Math.min(max, Math.max(min, safe))
  }
  if (!frameRates.includes(values.maxFps))
    values.maxFps = 0
  return values
}

/** The frame budget retains fractional milliseconds across display refreshes. */
export class FrameClock {
  private previousMs?: number
  private deadlineMs = 0
  private limit = 0

  reset() {
    this.previousMs = undefined
  }

  sample(nowMs: number, maxFps: number) {
    if (this.previousMs !== undefined && maxFps === this.limit && maxFps && nowMs + 0.1 < this.deadlineMs)
      return
    const elapsedMs = nowMs - (this.previousMs ?? nowMs)
    const intervalMs = maxFps ? 1000 / maxFps : 0
    if (this.previousMs === undefined || this.limit !== maxFps || nowMs - this.deadlineMs >= intervalMs)
      this.deadlineMs = nowMs
    this.limit = maxFps
    this.deadlineMs += intervalMs
    this.previousMs = nowMs
    return Math.min(0.05, Math.max(0, elapsedMs / 1000))
  }
}
