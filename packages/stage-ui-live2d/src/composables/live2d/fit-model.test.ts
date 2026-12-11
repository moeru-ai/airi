// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

type RuntimeEnvironment = 'browser' | 'capacitor' | 'electron'

const canvas = { width: 448, height: 1100 }
const model = { width: 1024, height: 2048 }

/** Stands in for the media query list that jsdom does not implement. */
class StubMediaQueryList implements MediaQueryList {
  onchange: ((this: MediaQueryList, event: MediaQueryListEvent) => void) | null = null

  constructor(readonly media: string, readonly matches: boolean) {}

  addEventListener() {}
  removeEventListener() {}
  addListener() {}
  removeListener() {}
  dispatchEvent() {
    return false
  }
}

/**
 * Reads the vertical anchor for one runtime environment and viewport.
 *
 * The offset reads the environment and the breakpoint lazily, so each case
 * imports a fresh copy with its own stubs and reads the value before the next
 * case replaces them.
 */
async function readOffsetY(options: { environment: RuntimeEnvironment, narrow: boolean }) {
  vi.resetModules()
  vi.stubEnv('RUNTIME_ENVIRONMENT', options.environment)
  vi.stubGlobal('matchMedia', (query: string) => new StubMediaQueryList(query, options.narrow && query.includes('max-width')))
  const { useFitModel } = await import('./fit-model')
  return useFitModel(canvas, model).value.y
}

describe('useFitModel', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  // https://github.com/moeru-ai/airi/issues/3770
  // ROOT CAUSE:
  //
  // The offset lifted the model only for `isStageWeb()`. Stage Pocket kept the
  // model at the canvas bottom, behind the chat that `MobileInteractiveArea`
  // draws there.
  //
  // We fixed this by giving both phone layouts the portrait offset.
  it('places stage-pocket portrait like stage-web portrait (Issue #3770)', async () => {
    const webY = await readOffsetY({ environment: 'browser', narrow: true })
    const pocketY = await readOffsetY({ environment: 'capacitor', narrow: true })

    expect(webY).toBe(canvas.height * 0.75)
    expect(pocketY).toBe(webY)
  })

  it('keeps the upper half in stage-pocket landscape', async () => {
    expect(await readOffsetY({ environment: 'capacitor', narrow: false })).toBe(canvas.height)
  })

  it('keeps the upper half in the desktop window', async () => {
    expect(await readOffsetY({ environment: 'electron', narrow: true })).toBe(canvas.height)
  })
})
