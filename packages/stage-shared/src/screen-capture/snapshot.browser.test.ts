import type { ElectronEventaContext } from './snapshot'

import { createContext, defineInvokeHandler } from '@moeru/eventa'
import { electron } from '@proj-airi/electron-eventa'
import { setupElectronScreenCapture } from '@proj-airi/electron-screen-capture/renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureScreenSnapshotFile, isScreenCaptureSupported } from './snapshot'

vi.mock('@proj-airi/electron-screen-capture/renderer', () => ({
  setupElectronScreenCapture: vi.fn(),
}))

vi.mock('../environment', () => ({
  isStageTamagotchi: vi.fn(),
}))

describe('screen capture browser support', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('handles getDisplayMedia cancellation cleanly without throwing', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(false)

    const notAllowedError = new Error('Permission denied')
    notAllowedError.name = 'NotAllowedError'

    const spy = vi.spyOn(navigator.mediaDevices, 'getDisplayMedia').mockRejectedValue(notAllowedError)

    const result = await captureScreenSnapshotFile()
    expect(spy).toHaveBeenCalledOnce()
    expect(result).toBeNull()
  })

  it('returns true when getDisplayMedia is available in browser', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(false)

    expect(isScreenCaptureSupported()).toBe(true)
  })

  it('requests permission and returns null on macOS when permission is denied', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')

    const mockRequest = vi.fn().mockResolvedValue(true)
    vi.mocked(setupElectronScreenCapture).mockReturnValue({
      getSources: vi.fn(),
      setSource: vi.fn(),
      selectWithSource: vi.fn(),
      resetSource: vi.fn(),
      checkMacOSPermission: vi.fn().mockResolvedValue('denied'),
      requestMacOSPermission: mockRequest,
    })

    const result = await captureScreenSnapshotFile({ context: createContext() as ElectronEventaContext })
    expect(result).toBeNull()
    expect(mockRequest).toHaveBeenCalledOnce()
  })

  it('uses selectWithSource when Electron thumbnail is empty and falls back to getDisplayMedia', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    const context = createContext()
    defineInvokeHandler(context, electron.screen.getPrimaryDisplay, () => ({ id: 10 }) as Electron.Display)

    const notAllowedError = new Error('Permission denied')
    notAllowedError.name = 'NotAllowedError'
    const getDisplayMediaSpy = vi.spyOn(navigator.mediaDevices, 'getDisplayMedia').mockRejectedValue(notAllowedError)

    const selectWithSourceSpy = vi.fn(async (selectFn: (sources: never[]) => string | Promise<string>, useFn: () => Promise<MediaStream>) => {
      const selectedId = await selectFn([])
      expect(selectedId).toBe('screen:0:0')
      return await useFn()
    })

    vi.mocked(setupElectronScreenCapture).mockReturnValue({
      getSources: vi.fn().mockResolvedValue([{ id: 'screen:0:0', name: 'Entire Screen', display_id: '10', thumbnail: new Uint8Array(0) }]),
      setSource: vi.fn(),
      selectWithSource: selectWithSourceSpy as ReturnType<typeof setupElectronScreenCapture>['selectWithSource'],
      resetSource: vi.fn(),
      checkMacOSPermission: vi.fn().mockResolvedValue('granted'),
      requestMacOSPermission: vi.fn(),
    })

    const result = await captureScreenSnapshotFile({ context: context as ElectronEventaContext })
    expect(selectWithSourceSpy).toHaveBeenCalledOnce()
    expect(getDisplayMediaSpy).toHaveBeenCalledOnce()
    expect(result).toBeNull()
  })
})
