import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useL2dViewControl } from '../../stores/view-control'
import { useFitModel } from './fit-model'

const model = { width: 2976, height: 4175 }

// https://github.com/moeru-ai/airi/issues/3770
// ROOT CAUSE:
//
// Pocket placed the model at the bottom of the canvas behind the chat.
// Use the raised anchor on portrait phones and keep it when the user drags the model.
describe('portrait Live2D placement in Pocket (Issue #3770)', () => {
  afterEach(() => {
    useL2dViewControl().position.value = { x: 0, y: 0 }
    vi.unstubAllEnvs()
  })

  it('raises the anchor only on portrait phones as the canvas rotates', () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const canvas = ref({ width: 390, height: 844 })
    const fit = useFitModel(canvas, model, true)

    expect(fit.value.y).toBe(633)
    expect(fit.value.x).toBe(195)
    expect(fit.value.scale).toBeCloseTo(780 / model.width)

    canvas.value = { width: 667, height: 375 }
    expect(fit.value.y).toBe(375)
    canvas.value = { width: 768, height: 1024 }
    expect(fit.value.y).toBe(1024)
    canvas.value = { width: 375, height: 667 }
    expect(fit.value.y).toBe(500.25)
  })

  it('keeps the bottom anchor for an existing custom position', () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const { position, usesPortraitAnchor, set } = useL2dViewControl()
    position.value.y = 42
    const fit = useFitModel({ width: 360, height: 800 }, model, usesPortraitAnchor)

    expect(fit.value.y).toBe(800)
    set('y', 41)
    expect(fit.value.y).toBe(800)
    set('y')
    expect(fit.value.y).toBe(600)
  })

  it('keeps the raised anchor during a drag and after reset', () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const { position, usesPortraitAnchor, set } = useL2dViewControl()
    const fit = useFitModel({ width: 390, height: 844 }, model, usesPortraitAnchor)

    position.value = { x: 1, y: 0 }
    expect(fit.value.y).toBe(633)
    position.value = { x: 2, y: 3 }
    expect(fit.value.y).toBe(633)
    expect(position.value.portraitAnchor).toBe(true)
    set('x')
    set('y')
    expect(position.value).toEqual({ x: 0, y: 0 })
    expect(fit.value.y).toBe(633)
  })

  it('keeps the bottom anchor in narrow desktop windows', () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
    const fit = useFitModel({ width: 390, height: 844 }, model, true)
    expect(fit.value.y).toBe(844)
  })
})
