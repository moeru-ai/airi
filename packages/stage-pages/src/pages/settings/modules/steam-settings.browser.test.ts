import en from '@proj-airi/i18n/locales/en'

import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { configureAsDefaultsIfEmpty } from '@proj-airi/stage-ui/stores/modules/default'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import ConsciousnessPage from './consciousness.vue'
import SpeechPage from './speech.vue'
import VisionPage from './vision.vue'

import 'virtual:uno.css'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it.each([
  ['consciousness', ConsciousnessPage],
  ['speech', SpeechPage],
  ['vision', VisionPage],
] as const)('keeps the signed-in Steam %s page on the managed models', async (name, component) => {
  vi.stubEnv('VITE_DISTRIBUTION', 'steam')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    flux: 0,
    documents: [],
    models: [{ id: 'auto', name: 'Auto' }],
    default: 'auto',
    voices: [{ id: 'sample', name: 'Sample' }],
  }))
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:path(.*)*', component }] })
  await router.push(`/settings/modules/${name}`)
  let ready: Promise<boolean> | undefined
  const view = render(defineComponent(() => {
    const auth = useAuthStore(pinia)
    const now = new Date()
    auth.$patch({
      token: 'test-access-token',
      user: { id: 'user', name: 'user', email: 'user@example.com', emailVerified: true, createdAt: now, updatedAt: now },
      session: { id: 'session', userId: 'user', token: 'token', expiresAt: new Date(Date.now() + 3600000), createdAt: now, updatedAt: now },
    })
    useSpeechStore(pinia).enabled = true
    ready = configureAsDefaultsIfEmpty()
    return () => h(component)
  }), {
    global: {
      directives: { motion: {} },
      plugins: [pinia, router, createI18n({ legacy: false, locale: 'en', messages: { en } })],
    },
  })
  onTestFinished(() => {
    view.unmount()
    disposePinia(pinia)
  })

  await ready
  await vi.waitFor(() => expect(view.container.textContent).toContain(name === 'speech' ? 'Sample' : 'Auto'))
  expect(view.container.querySelector('a[href*="providers"], a[href^="http"], input[type="password"]')).toBeNull()
  expect(view.container.textContent).not.toMatch(/provider|API key|OpenAI|OpenRouter|Ollama|ComfyUI|web search|Artistry/i)
})
