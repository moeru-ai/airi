import { describe, expect, it } from 'vitest'

import manifest from '../../fixtures/drawing-export-recovery.json'

import { runExportRecoveryAcceptance } from './demo-export-recovery-acceptance'
import { createRecoveryDemo } from './drawing-recovery-demo'
import { startRecoveryPreview } from './task-recovery-preview'

describe('isolated SVG export acceptance', () => {
  it('matches the recorded projections, file reads, writes and SHA-256 digests', async () => {
    expect(await runExportRecoveryAcceptance()).toEqual(manifest)
  })

  // https://github.com/moeru-ai/airi/pull/3851#discussion_r4959489465
  // ROOT CAUSE:
  // One static page forced all tabs to use Simplified Chinese.
  // Each response now uses the first browser language and keeps the same read-only state.
  it('selects the preview language per request without changing the session', async () => {
    const preview = await startRecoveryPreview()
    try {
      for (const [language, expected] of [['en-US', 'en'], ['zh-CN, en;q=0.8', 'zh-Hans'], ['zh-Hans', 'zh-Hans'], ['zh-cn', 'zh-Hans'], ['fr', 'en'], ['*', 'en']]) {
        const response = await fetch(preview.url, { headers: { 'Accept-Language': language } })
        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Language')).toBe(expected)
        expect(response.headers.get('Vary')).toBe('Accept-Language')
        await response.text()
      }
      const state = await fetch(new URL('/state', preview.url), { headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Airi-Preview': 'init' } })
      expect(await state.json()).toEqual(manifest.frames[0])
    }
    finally {
      await preview.close()
    }
  })

  it('serves the same records and checks the third export only once on reconnect', async () => {
    const preview = await startRecoveryPreview()
    try {
      const origin = new URL(preview.url).origin
      const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-Airi-Preview': 'init' }
      const state = await fetch(new URL('/state', origin), { headers })
      expect(state.status).toBe(200)
      expect(state.headers.get('Cache-Control')).toBe('no-store')
      expect(await state.json()).toEqual(manifest.frames[0])
      const token = state.headers.get('X-Airi-Preview')
      if (!token)
        throw new Error('The preview did not issue a session token.')

      const post = (path: string, extra?: Record<string, string>, body?: string) => fetch(new URL(path, origin), {
        method: 'POST',
        headers: { ...headers, 'Origin': origin, 'X-Airi-Preview': token, ...extra },
        body,
      })
      expect((await post('/reconnect', { 'X-Airi-Preview': 'expired' })).status).toBe(403)
      expect((await post('/reconnect', { Origin: 'https://example.com' })).status).toBe(403)
      expect((await post('/reconnect', undefined, 'unexpected')).status).toBe(413)
      expect((await post('/publish')).status).toBe(404)
      const requests = await Promise.all([post('/reconnect'), post('/reconnect')])
      expect(requests.map(response => response.status).sort()).toEqual([200, 409])
      expect(await requests.find(response => response.ok)?.json()).toEqual(manifest.frames[1])
      expect(await (await post('/edit')).json()).toEqual(manifest.frames[2])
      expect(await (await post('/close')).json()).toEqual(manifest.frames[3])
      expect((await post('/reconnect')).status).toBe(409)
    }
    finally {
      await preview.close()
    }
  })

  it('retires the old readback when the source changes during the disconnect', async () => {
    const demo = await createRecoveryDemo()
    try {
      expect(await demo.advance('/edit')).toMatchObject({
        stage: 'edited',
        steps: [
          { stepId: 'a', result: 'verified', freshness: 'unchanged' },
          { stepId: 'b', result: 'verified', freshness: 'unchanged' },
          { stepId: 'c', result: 'unknown', freshness: 'changed' },
        ],
        metrics: { writeAttempts: 3, published: 3, reads: 2 },
      })
      expect(await demo.advance('/reconnect')).toBeUndefined()
      expect(demo.snapshot().metrics).toMatchObject({ writeAttempts: 3, reads: 2 })
      expect(demo.digests()).not.toHaveProperty('c')
      expect(await demo.advance('/close')).toMatchObject({ stage: 'ended' })
    }
    finally {
      await demo.close()
    }
  })
})
