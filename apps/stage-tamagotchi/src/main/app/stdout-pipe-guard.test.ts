import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { installBrokenPipeGuard } from './stdout-pipe-guard'

describe('broken pipe guard', () => {
  it('absorbs POSIX EPIPE errors on guarded streams', () => {
    const stream = new PassThrough()
    installBrokenPipeGuard([stream])

    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    expect(() => stream.emit('error', epipe)).not.toThrow()
  })

  it('rethrows non-EPIPE stream errors', () => {
    const stream = new PassThrough()
    installBrokenPipeGuard([stream])

    const other = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    expect(() => stream.emit('error', other)).toThrow('disk full')
  })
})
