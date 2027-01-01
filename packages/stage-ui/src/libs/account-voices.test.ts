import { describe, expect, it } from 'vitest'

import { voiceOfDocument, voicesOfDocuments } from './account-voices'

function document(id: string, fields: Record<string, unknown>, deletedAt: string | null = null) {
  return { id, revision: 2, deletedAt, fields: Object.entries(fields).map(([key, value]) => ({ key, revision: 1, value })) }
}

describe('voiceOfDocument', () => {
  it('reads the voice, its name, its samples, and its market source', () => {
    expect(voiceOfDocument(document('v1', {
      '/voice': { provider: 'azure', voiceId: 'calm-1', rate: 1.1 },
      '/name': 'Calm',
      '/samples': [{ label: 'Listen', url: 'https://example.com/a.mp3' }],
      '/extensions/airi/market': { itemId: 'calm', version: 1, latestVersion: 2 },
    }))).toEqual({
      id: 'v1',
      revision: 2,
      name: 'Calm',
      voice: { provider: 'azure', voiceId: 'calm-1', rate: 1.1 },
      samples: [{ label: 'Listen', url: 'https://example.com/a.mp3' }],
      market: { itemId: 'calm', version: 1, latestVersion: 2 },
    })
  })

  it('skips a deleted document and one without a valid voice', () => {
    expect(voiceOfDocument(document('v1', { '/voice': { provider: 'azure', voiceId: 'x' } }, '2027-01-01T00:00:00.000Z'))).toBeUndefined()
    expect(voiceOfDocument(document('v2', { '/voice': { provider: 'azure' }, '/name': 'Broken' }))).toBeUndefined()
  })

  it('lists the live voices by name, and names a voice without a name by its voice id', () => {
    const voices = voicesOfDocuments([
      document('b', { '/voice': { provider: 'azure', voiceId: 'zeta' } }),
      document('a', { '/voice': { provider: 'azure', voiceId: 'x' }, '/name': 'Alpha' }),
    ])
    expect(voices.map(voice => [voice.id, voice.name, voice.samples])).toEqual([['a', 'Alpha', []], ['b', 'zeta', []]])
  })
})
