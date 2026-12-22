import type { ElectronEventaContext } from './snapshot'

import { createContext, defineInvokeHandler } from '@moeru/eventa'
import { electron } from '@proj-airi/electron-eventa'
import { setupElectronScreenCapture } from '@proj-airi/electron-screen-capture/renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureScreenSnapshotFile, isScreenCaptureSupported } from './snapshot'

const processPlatformState = vi.hoisted(() => ({ value: 'linux' as NodeJS.Platform }))

vi.mock('node:process', async (importOriginal) => {
  const original = await importOriginal<{ default: typeof import('node:process') }>()
  return {
    ...original,
    default: {
      ...original.default,
      get platform() {
        return processPlatformState.value
      },
    },
  }
})

vi.mock('@proj-airi/electron-screen-capture/renderer', () => ({
  setupElectronScreenCapture: vi.fn(),
}))

vi.mock('../environment', () => ({
  isStageTamagotchi: vi.fn(),
}))

type CapturerInstance = ReturnType<typeof setupElectronScreenCapture>

function createMockScreenCapturer(getSources: CapturerInstance['getSources']): CapturerInstance {
  return {
    getSources,
    setSource: vi.fn(),
    selectWithSource: vi.fn(),
    resetSource: vi.fn(),
    checkMacOSPermission: vi.fn().mockResolvedValue('granted'),
    requestMacOSPermission: vi.fn().mockResolvedValue(true),
  }
}

function createMockEventaContext(primaryDisplayId?: number): ElectronEventaContext {
  const context = createContext()
  if (primaryDisplayId !== undefined) {
    defineInvokeHandler(context, electron.screen.getPrimaryDisplay, () => ({ id: primaryDisplayId }) as Electron.Display)
  }
  return context as ElectronEventaContext
}

describe('captureScreenSnapshotFile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    processPlatformState.value = 'linux'
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('captures a screen thumbnail in electron environment when sources are available', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    const dummyBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0])
    const mockGetSources = vi.fn().mockResolvedValue([
      {
        id: 'screen:0:0',
        name: 'Entire Screen',
        display_id: '10',
        thumbnail: dummyBytes,
      },
    ])

    vi.mocked(setupElectronScreenCapture).mockReturnValue(createMockScreenCapturer(mockGetSources))

    const fakeContext = createMockEventaContext(10)
    const result = await captureScreenSnapshotFile({
      context: fakeContext,
      fileName: 'test-shot.jpg',
      width: 1280,
      height: 720,
    })

    expect(result).toBeInstanceOf(File)
    expect(result?.name).toBe('test-shot.jpg')
    expect(result?.type).toBe('image/jpeg')
    expect(mockGetSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 720 },
    })
  })

  it('matches the source display_id against the primary display id', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    const secondaryBytes = new Uint8Array([0x01, 0x02])
    const primaryBytes = new Uint8Array([0xAA, 0xBB, 0xCC])
    const mockGetSources = vi.fn().mockResolvedValue([
      {
        id: 'screen:0:0',
        name: 'Secondary Display',
        display_id: '1',
        thumbnail: secondaryBytes,
      },
      {
        id: 'screen:1:0',
        name: 'Primary Display',
        display_id: '42',
        thumbnail: primaryBytes,
      },
    ])

    vi.mocked(setupElectronScreenCapture).mockReturnValue(createMockScreenCapturer(mockGetSources))

    const fakeContext = createMockEventaContext(42)
    const result = await captureScreenSnapshotFile({
      context: fakeContext,
      fileName: 'primary-shot.jpg',
    })

    expect(result).toBeInstanceOf(File)
    const bytes = new Uint8Array(await result!.arrayBuffer())
    expect(Array.from(bytes)).toEqual(Array.from(primaryBytes))
  })

  it('falls back when electron desktop capturer returns empty thumbnail', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    const mockGetSources = vi.fn().mockResolvedValue([
      {
        id: 'screen:0:0',
        name: 'Entire Screen',
        display_id: '10',
        thumbnail: new Uint8Array(0),
      },
    ])

    vi.mocked(setupElectronScreenCapture).mockReturnValue(createMockScreenCapturer(mockGetSources))

    const fakeContext = createMockEventaContext(10)
    const result = await captureScreenSnapshotFile({
      context: fakeContext,
    })

    expect(result).toBeNull()
  })

  it('returns null when neither electron nor getDisplayMedia is supported', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(false)

    const result = await captureScreenSnapshotFile()
    expect(result).toBeNull()
  })

  it('requests permission and returns null when macOS permission is denied', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)
    processPlatformState.value = 'darwin'

    const mockRequest = vi.fn().mockResolvedValue(true)
    const mockCapturer = {
      ...createMockScreenCapturer(vi.fn()),
      checkMacOSPermission: vi.fn().mockResolvedValue('denied'),
      requestMacOSPermission: mockRequest,
    }
    vi.mocked(setupElectronScreenCapture).mockReturnValue(mockCapturer)

    const result = await captureScreenSnapshotFile({ context: createMockEventaContext(10) })
    expect(result).toBeNull()
    expect(mockRequest).toHaveBeenCalledOnce()
  })
})

describe('isScreenCaptureSupported', () => {
  it('returns true when context is provided in electron environment', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(true)

    const fakeContext = createMockEventaContext()
    expect(isScreenCaptureSupported(fakeContext)).toBe(true)
  })

  it('returns false when getDisplayMedia is absent', async () => {
    const { isStageTamagotchi } = await import('../environment')
    vi.mocked(isStageTamagotchi).mockReturnValue(false)

    expect(isScreenCaptureSupported()).toBe(false)
  })
})
