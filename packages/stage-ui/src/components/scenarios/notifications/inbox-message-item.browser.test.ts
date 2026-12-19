import type { InboxMessageView } from './inbox-presentation'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { createMemoryHistory, createRouter } from 'vue-router'

import InboxMessageItem from './inbox-message-item.vue'

function messageWithLink(url: string): InboxMessageView {
  return {
    id: 'message-1',
    title: 'Plans changed',
    body: 'Open the Flux page to see the new plans.',
    fullBody: true,
    action: { url, label: 'Open' },
    unread: true,
    createdAt: new Date('2026-12-01T00:00:00Z'),
  }
}

async function mountItem(url: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/settings/:page(.*)*', component: { template: '<div />' } },
    ],
  })
  await router.push('/')
  await router.isReady()

  const screen = await render(InboxMessageItem, {
    props: { message: messageWithLink(url), age: '1d' },
    global: { plugins: [router] },
  })

  return { router, screen }
}

describe('inbox message action link', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens an app link in the same tab and asks the host to close', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)

    const { router, screen } = await mountItem('https://airi.moeru.ai/settings/flux?tab=plans')
    await page.getByTestId('inbox-message-action').click()

    await expect.poll(() => router.currentRoute.value.fullPath).toBe('/settings/flux?tab=plans')
    expect(open).not.toHaveBeenCalled()
    expect(screen.emitted('open')).toHaveLength(1)
    expect(screen.emitted('leave')).toHaveLength(1)
  })

  it('opens another link in a new browsing context', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)

    const { router, screen } = await mountItem('https://example.com/survey')
    await page.getByTestId('inbox-message-action').click()

    expect(open).toHaveBeenCalledWith('https://example.com/survey', '_blank', 'noopener,noreferrer')
    expect(router.currentRoute.value.fullPath).toBe('/')
    expect(screen.emitted('open')).toHaveLength(1)
    expect(screen.emitted('leave')).toBeUndefined()
  })

  it('opens an AIRI page outside the app links in a new browsing context', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)

    const { screen } = await mountItem('https://airi.moeru.ai/docs/')
    await page.getByTestId('inbox-message-action').click()

    expect(open).toHaveBeenCalledOnce()
    expect(screen.emitted('leave')).toBeUndefined()
  })
})
