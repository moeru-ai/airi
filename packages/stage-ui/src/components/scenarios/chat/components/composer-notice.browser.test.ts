import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import ChatComposerNotice from './composer-notice.vue'
import ChatComposerNotices from './composer-notices.vue'

import { useCheckInStore } from '../../../../stores/checkin'

const stores: ReturnType<typeof createPinia>[] = []

afterEach(() => {
  for (const pinia of stores.splice(0))
    disposePinia(pinia)
})

describe('chat composer notice', () => {
  it('renders message, tone, and emits action and dismiss events', async () => {
    const onAction = vi.fn()
    const onDismiss = vi.fn()
    const view = render(ChatComposerNotice, {
      props: {
        tone: 'warning',
        icon: 'i-solar:bolt-bold-duotone',
        message: 'Low Flux balance',
        actionLabel: 'Top up',
        actionTestId: 'notice-action',
        dismissLabel: 'Dismiss',
        dismissTestId: 'notice-dismiss',
        noticeTestId: 'composer-notice',
        onAction,
        onDismiss,
      },
    })

    const notice = view.getByTestId('composer-notice')
    await expect.element(notice).toBeVisible()
    await expect.element(notice).toHaveTextContent('Low Flux balance')
    expect(view.container.querySelector('[data-testid="composer-notice"]')?.className).toContain('bg-orange-50/90')

    await view.getByTestId('notice-action').click()
    expect(onAction).toHaveBeenCalledOnce()

    await view.getByTestId('notice-dismiss').click()
    expect(onDismiss).toHaveBeenCalledOnce()

    await view.rerender({ visible: false })
    await expect.poll(() => view.container.querySelector('[data-testid="composer-notice"]')).toBeNull()
  })

  it('renders daily check-in reward inside the unified composer notices slot', async () => {
    const pinia = createPinia()
    stores.push(pinia)
    setActivePinia(pinia)
    const i18n = createI18n({
      legacy: false,
      locale: 'en',
      messages: {
        en: {
          stage: {
            chat: {
              'daily-check-in': {
                'granted': 'Daily check-in · +{amount} Flux',
                'dont-show-again': 'Don\'t show again',
                'dismiss': 'Dismiss',
              },
            },
          },
        },
      },
    })

    const checkIn = useCheckInStore(pinia)
    checkIn.recentReward = { amount: 5, day: '2026-12-05' }

    const view = render(ChatComposerNotices, {
      global: {
        plugins: [pinia, i18n],
      },
    })

    await expect.element(view.getByTestId('daily-checkin-notice')).toHaveTextContent('Daily check-in · +5 Flux')

    await view.getByTestId('daily-checkin-dismiss').click()
    await expect.poll(() => view.container.querySelector('[data-testid="daily-checkin-notice"]')).toBeNull()
  })
})
