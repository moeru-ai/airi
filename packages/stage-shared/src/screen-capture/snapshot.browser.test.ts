import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureScreenSnapshotFile, isScreenCaptureSupported } from './snapshot'

describe('screen capture browser support', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('handles getDisplayMedia cancellation cleanly without throwing', async () => {
    const notAllowedError = new Error('Permission denied')
    notAllowedError.name = 'NotAllowedError'

    const spy = vi.spyOn(navigator.mediaDevices, 'getDisplayMedia').mockRejectedValue(notAllowedError)

    const result = await captureScreenSnapshotFile()
    expect(spy).toHaveBeenCalledOnce()
    expect(result).toBeNull()
  })

  it('returns true when getDisplayMedia is available in browser', () => {
    expect(isScreenCaptureSupported()).toBe(true)
  })
})
