import { describe, expect, it } from 'vitest'

import { staysLocal } from './session-locality'

describe('staysLocal', () => {
  it('keeps a session of an import from another AI app on the device until the batch import stored it', () => {
    expect(staysLocal({ imported: { source: 'chatgpt', batchId: 'batch-1' } })).toBe(true)
    expect(staysLocal({ imported: { source: 'chatgpt', batchId: 'batch-1' }, cloudChatId: 'chat-1' })).toBe(false)
  })

  it('lets a normal conversation reach the cloud', () => {
    expect(staysLocal({})).toBe(false)
  })
})
