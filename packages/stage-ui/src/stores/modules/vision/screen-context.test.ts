import type { Conversation } from '@proj-airi/core-agent'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { OFFICIAL_CHAT_PROVIDER_ID } from '../../../libs/providers/providers/official/constants'
import { projectScreenContext, useScreenContextStore } from './screen-context'

const owner = { id: 'capture-a', userId: 'account', sessionId: 'session' }
const target = { userId: 'account', sessionId: 'session', providerId: OFFICIAL_CHAT_PROVIDER_ID }
const conversation: Conversation = {
  turns: [{ id: 'turn', type: 'user', content: [{ type: 'text', text: 'What is visible?' }] }],
}

describe('live screen descriptions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('projects only the newest description without editing history or storing an image', async () => {
    const screen = useScreenContextStore()
    await screen.begin(owner)
    expect(projectScreenContext(conversation, screen.current, target)).toBe(conversation)
    await screen.publish(owner.id, 'A dark tunnel', Date.now())
    await screen.publish(owner.id, 'A blue window', Date.now())
    const projected = projectScreenContext(conversation, screen.current, target)
    expect(projected.turns.at(-1)).toMatchObject({
      content: [
        { type: 'text', text: 'What is visible?' },
        { type: 'runtime-context', entries: [{ source: 'screen', text: expect.stringContaining('A blue window') }] },
      ],
    })
    expect(JSON.stringify(projected)).not.toContain('tunnel')
    expect(conversation.turns).toEqual([{ id: 'turn', type: 'user', content: [{ type: 'text', text: 'What is visible?' }] }])
  })

  it('isolates accounts, sessions, background turns, and provider changes', async () => {
    const screen = useScreenContextStore()
    await screen.begin(owner)
    await screen.publish(owner.id, 'Inventory', Date.now())
    for (const change of [{ userId: 'another' }, { sessionId: 'other' }, { providerId: 'openai' }, { providerId: undefined }])
      expect(projectScreenContext(conversation, screen.current, { ...target, ...change })).toBe(conversation)

    const background: Conversation = { turns: [] }
    expect(projectScreenContext(background, screen.current, target)).toBe(background)
  })

  it('rejects late frames and stops from a previous source and clears on stop', async () => {
    const screen = useScreenContextStore()
    await screen.begin(owner)
    await screen.stop(owner.id)
    expect(await screen.publish(owner.id, 'Cancelled', Date.now())).toBe(false)
    await screen.begin({ ...owner, id: 'capture-b' })
    await screen.publish('capture-b', 'Belts', Date.now())
    await screen.stop(owner.id)
    expect(await screen.publish(owner.id, 'Wrong source', Date.now())).toBe(false)
    expect(screen.current?.text).toBe('Belts')
    await screen.stop('capture-b')
    expect(screen.current).toBeNull()
  })

  it('drops stale, empty, and future frames even if the capture window closed unexpectedly', async () => {
    const screen = useScreenContextStore()
    await screen.begin(owner)
    for (const capturedAt of [Date.now() - 121_000, Date.now() + 60_000, Number.NaN]) {
      await screen.publish(owner.id, 'Stale', capturedAt)
      expect(projectScreenContext(conversation, screen.current, target)).toBe(conversation)
    }
    expect(await screen.publish(owner.id, '   ', Date.now())).toBe(false)
  })
})
