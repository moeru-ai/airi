import en from '@proj-airi/i18n/locales/en'

import { createPinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import ProfileSwitcherPopover from './profile-switcher-popover.vue'

import { useAiriCardStore } from '../../stores/modules/airi-card'

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en',
    messages: { en },
  })
}

describe('profile switcher', () => {
  // https://github.com/moeru-ai/airi/issues/1860
  it('keeps profile creation active after Save as New Profile for Issue #1860', async () => {
    // ROOT CAUSE:
    //
    // Closing the Reka Select after choosing the create action changed `open`
    // to false. The `open` watcher then called `cancelCreate()` and removed
    // the form before the user could enter a name.
    //
    // The form now owns outside-click dismissal, while Select owns its own
    // portal lifecycle. Closing the Select therefore does not cancel creation.
    const screen = await renderProfileSwitcher()

    await selectCreateAction(screen)

    await expect.element(screen.getByRole('textbox')).toBeVisible()
    await expect.element(screen.getByLabelText('profile-creation-active')).toHaveTextContent('true')
  })

  it('cancels the create form when the user clicks outside it', async () => {
    const screen = await renderProfileSwitcher()

    await selectCreateAction(screen)
    await expect.element(screen.getByRole('textbox')).toBeVisible()

    const document = screen.getByRole('textbox').element().ownerDocument
    document.body.click()

    await expect.poll(() => document.querySelectorAll('input[type="text"]').length).toBe(0)
    await expect.element(screen.getByLabelText('profile-creation-active')).toHaveTextContent('false')
  })
})

function createHarness() {
  return defineComponent({
    components: { ProfileSwitcherPopover },
    setup() {
      const creating = ref(false)
      const open = ref(false)

      return { creating, open }
    },
    template: `
      <ProfileSwitcherPopover v-model:open="open" v-model:creating="creating">
        <button type="button">Profile</button>
      </ProfileSwitcherPopover>
      <output aria-label="profile-creation-active">{{ creating }}</output>
    `,
  })
}

async function renderProfileSwitcher() {
  const pinia = createPinia()
  const screen = await render(createHarness(), {
    global: {
      plugins: [pinia, createTestI18n()],
    },
  })
  // "Save as New Profile" copies the active character, so the device needs one.
  const cards = useAiriCardStore(pinia)
  await cards.addCard({ name: 'Iru', version: '1.0.0' }, 'scratch')
  return screen
}

async function selectCreateAction(screen: Awaited<ReturnType<typeof render>>) {
  await screen.getByRole('combobox').click()
  const createOption = screen.getByRole('option', { name: 'Save as New Profile' }).element()
  createOption.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  createOption.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  createOption.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  // NOTICE:
  // VueUse suppresses duplicate clicks until the current task ends.
  // This helper dispatches all option events in one task.
  // Source/context: @vueuse/core onClickOutside click listener.
  // Remove when the option selection uses browser input across separate tasks.
  await new Promise(resolve => setTimeout(resolve, 0))
}
