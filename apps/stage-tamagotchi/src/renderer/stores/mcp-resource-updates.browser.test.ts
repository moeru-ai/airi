import type { ChatSessionMeta } from '@proj-airi/stage-ui/types/chat-session'

import { defineInvoke, defineInvokeHandler } from '@moeru/eventa'
import { PiniaColada } from '@pinia/colada'
import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { createPinia, disposePinia } from 'pinia'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { electronMcpResourceReleaseSessions, electronMcpResourceStageReady, electronMcpResourceSubscribe, electronMcpResourceSubscriptionEnded, electronMcpResourceUpdated } from '../../shared/eventa/mcp-resources'
import { useMcpResourceUpdatesStore } from './mcp-resource-updates'

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext, defineInvoke } = await import('@moeru/eventa')
  const { shallowRef } = await import('vue')
  const context = createContext()
  return {
    useElectronEventaContext: () => shallowRef(context),
    useElectronEventaInvoke: (event: Parameters<typeof defineInvoke>[1]) => defineInvoke(context, event),
  }
})

const target = { serverName: 'build', uri: 'build://status' }
const contents = [{ uri: 'build://status', text: 'failed' }]

function meta(sessionId: string, fields: Partial<ChatSessionMeta> = {}): ChatSessionMeta {
  return { sessionId, userId: 'user', characterId: 'character', createdAt: 0, updatedAt: 0, ...fields }
}

function setup() {
  const context = useElectronEventaContext().value
  const main = { ready: vi.fn(), release: vi.fn(), subscribe: vi.fn() }
  const pinia = createPinia()
  const view = render(defineComponent({ setup() {
    useMcpResourceUpdatesStore()
    return () => h('div')
  } }), { global: { plugins: [pinia, PiniaColada, createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false })] } })
  const store = useMcpResourceUpdatesStore(pinia)
  const stops = [
    defineInvokeHandler(context, electronMcpResourceStageReady, () => main.ready()),
    defineInvokeHandler(context, electronMcpResourceReleaseSessions, input => main.release(input)),
    defineInvokeHandler(context, electronMcpResourceSubscribe, input => main.subscribe(input)),
  ]
  onTestFinished(() => {
    store.dispose()
    stops.forEach(stop => stop())
    view.unmount()
    disposePinia(pinia)
  })
  const sessions = useChatSessionStore(pinia)
  sessions.sessionMetas = {
    own: meta('own'),
    other: meta('other'),
    scene: meta('scene', { bindings: ['discord:channel'] }),
    task: meta('task', { recipeId: 'recipe' }),
    hidden: meta('hidden', { hidden: true }),
    archived: meta('archived', { archivedAt: 1 }),
  }
  return { store, sessions, main, send: defineInvoke(context, electronMcpResourceUpdated) }
}

describe('useMcpResourceUpdatesStore', () => {
  it('stores the newest update of each open conversation and reports the others as gone', async () => {
    const { store, main, send } = setup()
    await store.start()
    expect(main.ready).toHaveBeenCalledOnce()

    const receipt = await send({ ...target, contents, revision: 1, sessionIds: ['own', 'scene', 'task', 'hidden', 'archived', 'missing'] })
    expect(receipt).toEqual({ goneSessionIds: ['scene', 'task', 'hidden', 'archived', 'missing'] })
    await send({ ...target, contents: [{ uri: target.uri, text: 'fixed' }], revision: 2, sessionIds: ['own'] })
    expect([...store.updates.values()]).toEqual([{ ...target, sessionId: 'own', contents: [{ uri: target.uri, text: 'fixed' }], revision: 2 }])
  })

  it('ignores a repeated revision, but not the same text with a new revision', async () => {
    const { store, send } = setup()
    await store.start()
    await send({ ...target, contents, revision: 1, sessionIds: ['own', 'other'] })
    const first = store.updates
    await expect(send({ ...target, contents, revision: 1, sessionIds: ['own', 'other'] })).resolves.toEqual({ goneSessionIds: [] })
    expect(store.updates).toBe(first)

    expect([...store.updates.values()].map(update => update.sessionId)).toEqual(['own', 'other'])

    await send({ ...target, contents, revision: 2, sessionIds: ['own', 'other'] })
    expect([...store.updates.values()][0].revision).toBe(2)
  })

  it('drops only the ended subscription before the conversation follows the resource again', async () => {
    const { store, send } = setup()
    await store.start()
    const subscription = { ...target, sessionId: 'own' }
    await send({ ...target, contents, revision: 1, sessionIds: ['own', 'other'] })
    await send({ ...target, serverName: 'another', contents, revision: 2, sessionIds: ['own'] })

    await useElectronEventaContext().value.emit(electronMcpResourceSubscriptionEnded, subscription)
    await store.subscribe(subscription)

    expect([...store.updates.values()]).toMatchObject([
      { serverName: 'build', sessionId: 'other' },
      { serverName: 'another', sessionId: 'own' },
    ])
    await send({ ...target, contents, revision: 3, sessionIds: ['own'] })
    expect(store.updates.size).toBe(3)
  })

  it('clears the Stage cache on disposal without ending subscriptions in Main', async () => {
    const { store, main, send } = setup()
    await store.start()
    await send({ ...target, contents, revision: 1, sessionIds: ['own', 'other'] })

    store.dispose()
    expect(store.updates.size).toBe(0)
    expect(main.release).not.toHaveBeenCalled()
  })

  it('rejects an invalid update', async () => {
    const { store, send } = setup()
    await store.start()
    await expect(send({ ...target, contents: [{ uri: target.uri, text: 'a'.repeat(16_385) }], revision: 1, sessionIds: ['own'] })).rejects.toThrow()
    expect(store.updates.size).toBe(0)
  })

  it('ends the subscriptions of a deleted and of an archived conversation', async () => {
    const { store, sessions, main, send } = setup()
    await store.start()
    await send({ ...target, contents, revision: 1, sessionIds: ['own', 'other'] })

    delete sessions.sessionMetas.own
    await vi.waitFor(() => expect(main.release).toHaveBeenCalledWith({ sessionIds: ['own'] }))
    expect([...store.updates.values()].map(update => update.sessionId)).toEqual(['other'])

    sessions.sessionMetas.other = meta('other', { archivedAt: 1 })
    await vi.waitFor(() => expect(main.release).toHaveBeenLastCalledWith({ sessionIds: ['other'] }))
    expect(store.updates.size).toBe(0)
  })

  it('subscribes only a conversation that can follow a resource', async () => {
    const { store, main } = setup()
    await expect(store.subscribe({ ...target, sessionId: 'archived' })).rejects.toThrow('cannot follow')
    await store.subscribe({ ...target, sessionId: 'own' })
    expect(main.subscribe).toHaveBeenCalledOnce()
    expect(main.subscribe).toHaveBeenCalledWith({ ...target, sessionId: 'own' })
  })
})
