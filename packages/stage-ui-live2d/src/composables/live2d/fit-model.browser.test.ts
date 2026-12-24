import { afterEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { ref } from 'vue'

import { useFitModel } from './fit-model'

async function setViewport(width: number, height: number) {
  await page.viewport(width, height)
  await vi.waitFor(() => {
    expect(window.innerWidth).toBe(width)
    expect(window.matchMedia('(min-width: 768px)').matches).toBe(width >= 768)
  })
}

describe('useFitModel', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // https://github.com/moeru-ai/airi/issues/3770
  // ROOT CAUSE:
  //
  // `fit-model.ts` only checked `isStageWeb()` for the `0.75` narrow-viewport
  // vertical offset, so Stage Pocket (`capacitor`) fell back to `1` and placed
  // the character behind the mobile chat.
  //
  // We fixed this by applying the `0.75` offset to both `isStageWeb()` and
  // `isStageCapacitor()` targets.
  it('lifts the vertical anchor on narrow Stage Pocket viewports to match Stage Web (Issue #3770)', async () => {
    await setViewport(390, 844)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const pocketFit = useFitModel({ width: 390, height: 844 }, { width: 1000, height: 1000 })
    await expect.poll(() => pocketFit.value.y).toBe(844 * 0.75)
    expect(pocketFit.value.x).toBe(195)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'browser')
    const webFit = useFitModel({ width: 390, height: 844 }, { width: 1000, height: 1000 })
    expect(webFit.value.y).toBe(844 * 0.75)
  })

  it('keeps the upper-half anchor on wide Stage Pocket viewports and narrow Electron windows (Issue #3770)', async () => {
    await setViewport(1280, 720)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const widePocketFit = useFitModel({ width: 1280, height: 720 }, { width: 1000, height: 1000 })
    await expect.poll(() => widePocketFit.value.y).toBe(720)

    await setViewport(390, 844)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
    const tamagotchiFit = useFitModel({ width: 390, height: 844 }, { width: 1000, height: 1000 })
    expect(tamagotchiFit.value.y).toBe(844)
  })

  it('updates the Stage Pocket vertical anchor when the viewport crosses the mobile breakpoint (Issue #3770)', async () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    await setViewport(1280, 720)

    const canvas = ref({ width: 1280, height: 720 })
    const fit = useFitModel(canvas, { width: 1000, height: 1000 })
    await expect.poll(() => fit.value.y).toBe(720)

    await setViewport(390, 844)
    canvas.value = { width: 390, height: 844 }
    await expect.poll(() => fit.value.y).toBe(844 * 0.75)
  })

  it('keeps the desktop anchor at 768px and lifts at 767px to match mobile chat layout (Issue #3770)', async () => {
    await setViewport(768, 1024)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const pocketAtMd = useFitModel({ width: 768, height: 1024 }, { width: 1000, height: 1000 })
    await expect.poll(() => pocketAtMd.value.y).toBe(1024)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'browser')
    const webAtMd = useFitModel({ width: 768, height: 1024 }, { width: 1000, height: 1000 })
    expect(webAtMd.value.y).toBe(1024)

    await setViewport(767, 1024)

    vi.stubEnv('RUNTIME_ENVIRONMENT', 'capacitor')
    const pocketBelowMd = useFitModel({ width: 767, height: 1024 }, { width: 1000, height: 1000 })
    await expect.poll(() => pocketBelowMd.value.y).toBe(1024 * 0.75)
  })
})
