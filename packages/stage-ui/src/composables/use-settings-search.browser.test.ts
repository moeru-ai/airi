import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import { settingsSearch } from '../libs/settings-search'
import { useSettingsSearch } from './use-settings-search'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('settings search distribution', () => {
  it.each(['steam', 'direct'])('checks child routes, module pages and runtime destinations in %s', async (distribution) => {
    vi.stubEnv('VITE_DISTRIBUTION', distribution)
    const restrictedItems = vi.fn(() => [{ key: 'server', title: 'Test server' }])
    const remove = settingsSearch.provide('test:modules', {
      routes: [
        '/settings/modules',
        { path: '/settings/modules/mcp', items: restrictedItems },
        {
          path: '/settings/modules/speech',
          items: () => [
            { key: 'voice', title: 'Test voice' },
            { key: 'legacy', title: 'Test legacy', to: '/settings/modules/artistry?from=old' },
          ],
        },
      ],
      pages: () => [{ title: 'Test provider', to: '/settings/providers/chat/example' }],
    })

    try {
      const pages = [
        ['/settings/modules', 'Modules'],
        ['/settings/modules/memory-short-term', 'Test placeholder'],
        ['/settings/modules/speech', 'Test speech'],
        ['/settings/modules/mcp', 'Test integration'],
        ['/settings/providers/chat/example', 'Connection'],
      ] as const
      const router = createRouter({
        history: createMemoryHistory(),
        routes: pages.map(([path, title]) => ({ path, meta: { title }, component: { render: () => null } })),
      })
      await router.push('/settings/modules')
      const search = defineComponent({
        setup() {
          const results = useSettingsSearch('test')
          return () => h('ul', results.value.map(result => h('li', result.title)))
        },
      })
      const screen = await render(search, {
        global: { plugins: [router, createI18n({ legacy: false, locale: 'en' })] },
      })

      await expect.element(screen.getByText('Test voice')).toBeVisible()
      const titles = [...screen.container.querySelectorAll('li')].map(row => row.textContent).sort()
      if (distribution === 'steam') {
        expect(titles).toEqual(['Test speech', 'Test voice'])
        expect(restrictedItems).not.toHaveBeenCalled()
      }
      else {
        expect(titles).toEqual(['Test integration', 'Test legacy', 'Test placeholder', 'Test provider', 'Test server', 'Test speech', 'Test voice'])
        expect(restrictedItems).toHaveBeenCalledOnce()
      }
    }
    finally {
      remove()
    }
  })
})
