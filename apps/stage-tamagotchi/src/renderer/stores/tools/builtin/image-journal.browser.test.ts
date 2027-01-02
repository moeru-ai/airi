import en from '@proj-airi/i18n/locales/en'

import { defineInvokeHandler } from '@moeru/eventa'
import { artistryGenerateHeadless } from '@proj-airi/stage-shared'
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useArtistryStore } from '@proj-airi/stage-ui/stores/modules/artistry'
import { parseISO } from 'date-fns'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent } from 'vue'
import { createI18n } from 'vue-i18n'

import { imageJournalTools } from './image-journal'

const ipc = await vi.hoisted(async () => {
  const { createContext } = await import('@moeru/eventa')
  return { context: createContext() }
})

vi.mock('@moeru/eventa/adapters/electron/renderer', () => ({
  createContext: () => ({ context: ipc.context }),
}))

let pinia: ReturnType<typeof createPinia>

beforeEach(() => {
  localStorage.clear()
  pinia = createPinia()
  setActivePinia(pinia)
  vi.stubGlobal('electron', { ipcRenderer: {} })
  render(defineComponent({
    setup() {
      useAiriCardStore()
      useBackgroundStore()
      return () => null
    },
  }), { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] } })
})

afterEach(() => {
  vi.useRealTimers()
  disposePinia(pinia)
  localStorage.clear()
  vi.unstubAllGlobals()
})

// https://github.com/moeru-ai/airi/pull/3464#discussion_r5031592907
// ROOT CAUSE:
// The date-fns Pp pattern defaulted to US dates and omitted seconds.
// intlFormat uses the host locale with the same fields as Date.toLocaleString().
it.each([null, 'Evening sky'])('uses the host date and time only when the title is missing (%s)', async (title) => {
  const now = parseISO('2026-12-23T17:08:34')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const tools = await imageJournalTools()
  const tool = tools.find(tool => tool.name === 'image_journal')!
  const handler = defineInvokeHandler(ipc.context, artistryGenerateHeadless, () => ({
    base64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  }))
  try {
    const result = await tool.execute({
      action: 'create',
      prompt: 'A landscape.',
      title,
      query: null,
      mode: 'inline',
      width: null,
      height: null,
    }, { callId: 'journal-title' })
    const entry = JSON.parse(String(result)) as { entryId: string, title: string }
    const expected = title ?? `Generation ${now.toLocaleString()}`
    expect(entry.title).toBe(expected)
    expect(useBackgroundStore().entries.get(entry.entryId)?.title).toBe(expected)
  }
  finally {
    handler()
  }
})

// The tool lacked dimensions, so a 1024x1024 retry reused an invalid 1080px default.
it('sends explicit retry dimensions through the headless IPC options', async () => {
  const tools = await imageJournalTools()
  const tool = tools.find(tool => tool.name === 'image_journal')!
  expect(tool.inputSchema.schema).toMatchObject({
    properties: { width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] } },
    required: expect.arrayContaining(['width', 'height']),
  })
  const store = useArtistryStore()
  store.openaiImageWidth = '1920'
  store.openaiImageHeight = '1080'
  store.globalProvider = 'openai-image'
  store.globalProviderOptions = { width: 1536, height: 1024, seed: 42 }
  const generate = vi.fn<(payload: unknown) => void>()
  const handler = defineInvokeHandler(ipc.context, artistryGenerateHeadless, (payload) => {
    generate(payload)
    return { error: 'Test service stopped before generation.' }
  })
  try {
    await tool.execute({
      action: 'create',
      prompt: 'A landscape.',
      title: null,
      query: null,
      mode: 'inline',
      width: 1024,
      height: 1024,
    }, { callId: 'image-retry' })
    expect(generate).toHaveBeenCalledOnce()
    expect(generate.mock.calls[0]?.[0]).toMatchObject({
      options: { width: 1024, height: 1024, seed: 42 },
      globals: { openaiImageWidth: '1920', openaiImageHeight: '1080' },
    })
    await tool.execute({
      action: 'create',
      prompt: 'A landscape.',
      title: null,
      query: null,
      mode: 'inline',
      width: null,
      height: null,
    }, { callId: 'image-defaults' })
    expect(generate.mock.calls[1]?.[0]).toMatchObject({ options: { width: 1536, height: 1024, seed: 42 } })
    await expect(tool.execute({
      action: 'create',
      prompt: 'A landscape.',
      width: 1024,
      height: null,
    }, { callId: 'image-partial' })).rejects.toThrow('Set both width and height')
    expect(generate).toHaveBeenCalledTimes(2)
  }
  finally {
    handler()
  }
})
