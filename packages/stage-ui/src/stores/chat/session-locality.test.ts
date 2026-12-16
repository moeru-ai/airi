import { describe, expect, it } from 'vitest'

import { staysLocal } from './session-locality'

describe('staysLocal', () => {
  it('keeps a session of an import from another AI app on the device', () => {
    expect(staysLocal({ imported: { source: 'chatgpt', batchId: 'batch-1' } })).toBe(true)
  })

  it('lets a normal conversation reach the cloud', () => {
    expect(staysLocal({})).toBe(false)
  })
})
