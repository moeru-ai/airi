import type { AnnouncementContent } from '../../../composables/announcements'

import en from '@proj-airi/i18n/locales/en'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import AnnouncementBoard from './announcement-board.vue'

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

function announcement(id: string, fields: Partial<AnnouncementContent> = {}): AnnouncementContent {
  return {
    id,
    locale: 'en',
    layout: 'portrait',
    title: `Title ${id}`,
    body: `Body ${id}`,
    coverUrl: '',
    actionLabel: '',
    actionUrl: '',
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '',
    autoOpen: false,
    ...fields,
  }
}

describe('announcement board', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens the action link in a new browsing context and reports the click', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const item = announcement('a', { actionUrl: 'https://example.com/survey', actionLabel: 'Open survey' })
    const screen = render(AnnouncementBoard, { props: { items: [item] }, global: { plugins: [i18n] } })

    const action = screen.getByRole('button', { name: 'Open survey' })
    await expect.element(action).toBeInTheDocument()
    await action.click()

    // The onward arrow sits after the label, as for any external link.
    const label = [...action.element().querySelectorAll('span')].find(span => span.textContent === 'Open survey')!
    const icon = action.element().querySelector('.i-solar\\:arrow-right-up-linear')!
    expect(icon.getBoundingClientRect().left).toBeGreaterThan(label.getBoundingClientRect().left)

    expect(open).toHaveBeenCalledWith('https://example.com/survey', '_blank', 'noopener,noreferrer')
    expect(screen.emitted('actionClick')?.[0]).toEqual([item])
  })

  it('shows no action without both a link and a label', async () => {
    const screen = render(AnnouncementBoard, {
      props: { items: [announcement('a', { actionUrl: 'https://example.com' })] },
      global: { plugins: [i18n] },
    })
    await expect.element(screen.getByRole('heading', { name: 'Title a' })).toBeInTheDocument()
    expect(screen.container.querySelector('[data-testid="announcement-action"]')).toBeNull()
  })

  it('marks unread items with a dot and switches the reading pane on selection', async () => {
    const screen = render(AnnouncementBoard, {
      props: { items: [announcement('a'), announcement('b')], unreadIds: new Set(['b']) },
      global: { plugins: [i18n] },
    })

    const tabs = screen.getByRole('tab')
    await expect.element(tabs.first()).toBeInTheDocument()
    expect(tabs.nth(1).element().querySelector('[data-badge="dot"]')).not.toBeNull()
    expect(tabs.first().element().querySelector('[data-badge="dot"]')).toBeNull()

    await tabs.nth(1).click()
    await expect.element(screen.getByRole('heading', { name: 'Title b' })).toBeVisible()
    expect(screen.emitted('update:selectedId')?.at(-1)).toEqual(['b'])
  })

  it('uses standard buttons as the title pills of the drawer', async () => {
    const screen = render(AnnouncementBoard, {
      props: { items: [announcement('a'), announcement('b')], surface: 'drawer', unreadIds: new Set(['a']) },
      global: { plugins: [i18n] },
    })

    const pills = screen.getByRole('tab')
    await expect.element(pills.first()).toHaveTextContent('Title a')
    expect(pills.first().element().tagName).toBe('BUTTON')
    expect(pills.first().element().querySelector('[data-badge="dot"]')).not.toBeNull()

    await pills.nth(1).click()
    await expect.element(screen.getByRole('heading', { name: 'Title b' })).toBeInTheDocument()
  })
})
