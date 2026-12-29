import en from '@proj-airi/i18n/locales/en'

import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import CardEditor from './CardEditor.vue'

import 'virtual:uno.css'

describe('card editor turn limit', () => {
  let pinia: ReturnType<typeof createPinia>

  beforeEach(async () => {
    localStorage.clear()
    pinia = createPinia()
    await page.viewport(1280, 900)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    disposePinia(pinia)
    localStorage.clear()
  })

  it('keeps model-only legacy values off the Steam form and preserves them on an unrelated edit', async () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    })
    await router.push('/settings/airi-card/new')
    const screen = await render(CardEditor, {
      props: { cardId: '', initialSection: 'modules' },
      global: {
        plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } }), router],
      },
    })
    const store = useAiriCardStore(pinia)
    const cardId = await store.addCard({ name: 'Sample', version: '1.0.0' }, 'scratch')
    const modules = store.cards.get(cardId)!.extensions.airi.modules
    modules.consciousness = { provider: '', model: 'legacy-chat' }
    modules.speech = { provider: '', model: 'legacy-speech', voice_id: 'legacy-voice' }
    await screen.rerender({ cardId, initialSection: 'modules' })
    await expect.element(screen.getByRole('button', { name: 'Save changes', exact: true }).first()).toBeVisible()
    expect(screen.container.textContent).not.toMatch(/legacy-|provider/i)
    await screen.rerender({ initialSection: 'settings' })
    await screen.getByRole('spinbutton', { name: 'Turns to remember' }).fill('16')
    await screen.getByRole('button', { name: 'Save changes', exact: true }).first().click()
    await expect.poll(() => store.getCard(cardId)?.extensions.airi.contextWindow).toBe(16)
    const saved = store.getCard(cardId)!.extensions.airi.modules
    expect(saved.consciousness.model).toBe('legacy-chat')
    expect(saved.speech.model).toBe('legacy-speech')
  })

  it('shows All for existing cards and saves a limit, zero, and All', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    })
    await router.push('/settings/airi-card/new')
    const screen = await render(CardEditor, {
      props: { cardId: '', initialSection: 'settings' },
      global: {
        plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } }), router],
      },
    })
    const store = useAiriCardStore(pinia)
    const cardId = await store.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await screen.rerender({ cardId, initialSection: 'settings' })

    const input = screen.getByRole('spinbutton', { name: 'Turns to remember' })
    await expect.element(input).toHaveValue(null)
    await expect.element(input).toHaveAttribute('placeholder', 'All')
    for (const [text, expected] of [['20', 20], ['0', 0], ['', -1]] as const) {
      await input.fill(text)
      await screen.getByRole('button', { name: 'Save changes', exact: true }).first().click()
      await expect.poll(() => store.getCard(cardId)?.extensions.airi.contextWindow).toBe(expected)
    }
  })
})
