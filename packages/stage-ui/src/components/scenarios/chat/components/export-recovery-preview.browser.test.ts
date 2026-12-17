import en from '@proj-airi/i18n/locales/en'
import zhHans from '@proj-airi/i18n/locales/zh-Hans'

import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import ExportRecoveryPreview from './export-recovery-preview.vue'

type Drawing = InstanceType<typeof ExportRecoveryPreview>['$props']['steps'][number]

const a: Drawing = { stepId: 'a', authorization: 'granted', dispatch: 'delivered', result: 'verified', freshness: 'unchanged' }
const b: Drawing = { ...a, stepId: 'b' }
const c: Drawing = { ...a, stepId: 'c' }

function mount(steps: Drawing[], locale = 'en') {
  return render(ExportRecoveryPreview, {
    props: { steps, closed: false },
    global: { plugins: [createI18n({ legacy: false, locale, messages: { en, 'zh-Hans': zhHans } })] },
  })
}

describe('drawing export preview', () => {
  it('shows the unchecked file, then updates when the last check arrives', async () => {
    const screen = mount([b, { ...c, result: 'unknown' }, a])
    await expect.element(screen.getByText('Preview with sample data')).toBeVisible()
    await expect.element(screen.getByRole('status')).toHaveTextContent('2/3 checked')
    await expect.element(screen.getByText('Request delivered, file not checked')).toBeVisible()
    await expect.element(screen.getByText('Check the version and file digest of C.pdf before you export it again.')).toBeVisible()
    await expect.element(screen.getByRole('button')).not.toBeInTheDocument()

    await screen.rerender({ steps: [a, b, c] })
    await expect.element(screen.getByRole('status')).toHaveTextContent('3/3 checked')
    await expect.element(screen.getByText('All versions and file digests match. This check does not open the PDFs.')).toBeVisible()
    await expect.element(screen.getByText('Request delivered, file not checked')).not.toBeInTheDocument()
  })

  it.each(['changed', 'dependency_changed'] as const)('does not count an old match after a %s update', async (freshness) => {
    const screen = mount([a, b, c], 'zh-Hans')
    await expect.element(screen.getByRole('status')).toHaveTextContent('已核对 3/3 份')
    await screen.rerender({ steps: [a, b, { ...c, freshness }] })
    await expect.element(screen.getByRole('status')).toHaveTextContent('已核对 2/3 份')
    await expect.element(screen.getByText('原核验记录已失效')).toBeVisible()
    await expect.element(screen.getByText('只需重新核对 C.pdf，另两份的记录仍然有效。')).toBeVisible()
  })

  it('shows no old count after close and does not infer closure from a missing result', async () => {
    const screen = mount([a, b, { ...c, dispatch: 'unknown', result: 'unknown' }])
    await expect.element(screen.getByRole('status')).toHaveTextContent('2/3 checked')
    await expect.element(screen.getByText('No current evidence')).toBeVisible()

    await screen.rerender({ closed: true, steps: [a, b, c] })
    await expect.element(screen.getByRole('status')).toHaveTextContent('Check ended')
    await expect.element(screen.getByText('Version and digest match')).not.toBeInTheDocument()
    await expect.element(screen.getByText('No current records are available. This does not mean the export failed.')).toBeVisible()
    await expect.element(screen.getByRole('button')).not.toBeInTheDocument()
  })

  it('does not promote duplicate, missing, denied, or undelivered rows', async () => {
    const screen = mount([a, a, b])
    await expect.element(screen.getByRole('status')).toHaveTextContent('1/3 checked')
    await screen.rerender({ steps: [{ ...a, authorization: 'denied' }, { ...b, dispatch: 'not_dispatched' }, { ...c, freshness: 'unknown' }] })
    await expect.element(screen.getByRole('status')).toHaveTextContent('0/3 checked')
    await expect.element(screen.getByText('Request not sent')).toBeVisible()
  })
})
