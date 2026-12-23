import OpusScript from 'opusscript'

import { describe, expect, it, vi } from 'vitest'

import { OpusDecoder } from './opus'

describe('opusDecoder', () => {
  it('frees the OpusScript instance exactly once when the stream is destroyed', async () => {
    const deleteSpy = vi.spyOn(OpusScript.prototype, 'delete')
    try {
      const decoder = new OpusDecoder(48000, 1)
      const closed = new Promise(resolve => decoder.once('close', resolve))

      decoder.destroy()
      await closed

      expect(deleteSpy).toHaveBeenCalledTimes(1)
    }
    finally {
      deleteSpy.mockRestore()
    }
  })

  it('does not throw when the OpusScript instance was never assigned', () => {
    const decoder = Object.create(OpusDecoder.prototype) as OpusDecoder
    const callback = vi.fn()

    expect(() => decoder._destroy(null, callback)).not.toThrow()
    expect(callback).toHaveBeenCalledWith(null)
  })
})
