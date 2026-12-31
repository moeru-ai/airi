import type { AuthorizationHandler } from '@proj-airi/stage-ui/libs/auth'
import type { ChatSessionMeta } from '@proj-airi/stage-ui/types/chat-session'
import type { Component } from 'vue'

import SharedInteractiveArea from '@proj-airi/stage-layouts/components/Layouts/InteractiveArea'
import MobileInteractiveArea from '@proj-airi/stage-layouts/components/Layouts/MobileInteractiveArea'

import { PiniaColada } from '@pinia/colada'
import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { useThreeViewControl } from '@proj-airi/stage-ui-three'
import { browserAuthorizationHandler, registerAuthorizationHandler } from '@proj-airi/stage-ui/libs/auth'
import { trackPendingActions } from '@proj-airi/stage-ui/libs/pinia/pending-actions'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useChatStreamStore } from '@proj-airi/stage-ui/stores/chat/stream-store'
import { useL2dViewControl } from '@proj-airi/stage-ui/stores/live2d'
import { useSettingsStageModel } from '@proj-airi/stage-ui/stores/settings/stage-model'
import { createPinia, disposePinia } from 'pinia'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { page, userEvent } from 'vitest/browser'
import { defineComponent, h, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import InteractiveArea from './InteractiveArea.vue'

import { electronChatSessionShown } from '../../shared/eventa'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

const { mcpRuntimeStatusInvoke, openSettings, sessionApprovalGrantInvoke, sessionApprovalDetailsInvoke, sessionApprovalPreviewInvoke, hostApprovalListInvoke } = vi.hoisted(() => ({
  // The bundled Terminal is off, so chat has no desktop tools.
  mcpRuntimeStatusInvoke: vi.fn(async () => ({ path: '', servers: [], updatedAt: 0 })),
  // It answers each invoke without a mock of its own, and an invoke always returns a promise.
  openSettings: vi.fn(async () => {}),
  sessionApprovalGrantInvoke: vi.fn(),
  sessionApprovalDetailsInvoke: vi.fn(async (_input: { sessionId: string, lane: 'terminal' | 'computer_use' }): Promise<{ mode: 'ask' | 'auto' | 'full', appName?: string, allowedApps?: string[] }> => ({ mode: 'ask' })),
  sessionApprovalPreviewInvoke: vi.fn(async (_input: { sessionId: string, lane: 'terminal' | 'computer_use', mode: 'auto' | 'full', allowedApps?: string[] }): Promise<{ token: string, appName?: string, allowedApps?: string[], availableApps?: string[] }> => ({ token: 'preview-token' })),
  hostApprovalListInvoke: vi.fn(async () => []),
}))

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext } = await import('@moeru/eventa')
  const { shallowRef } = await import('vue')
  const { hostApprovalList, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview } = await import('../../shared/eventa/terminal-approval')
  const { electronMcpGetRuntimeStatus } = await import('../../shared/eventa')
  const context = shallowRef(createContext())
  return {
    useElectronEventaContext: () => context,
    useElectronEventaInvoke: (event: unknown) => {
      if (event === sessionApprovalGrant)
        return sessionApprovalGrantInvoke
      if (event === sessionApprovalGrantDetails)
        return sessionApprovalDetailsInvoke
      if (event === sessionApprovalGrantPreview)
        return sessionApprovalPreviewInvoke
      if (event === hostApprovalList)
        return hostApprovalListInvoke
      if (event === electronMcpGetRuntimeStatus)
        return mcpRuntimeStatusInvoke
      return openSettings
    },
  }
})

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en',
    missingWarn: false,
    fallbackWarn: false,
    messages: { en: {} },
  })
}

async function renderArea(component: Component = InteractiveArea, options: { providerConfigured?: boolean } = {}) {
  useL2dViewControl().viewControlsEnabled.value = false
  useThreeViewControl().viewControlsEnabled.value = false
  const sessionB: ChatSessionMeta = {
    sessionId: 'session-b',
    userId: 'local',
    characterId: 'default',
    createdAt: 1,
    updatedAt: 1,
  }
  const sessionA: ChatSessionMeta = {
    ...sessionB,
    sessionId: 'session-a',
    createdAt: 2,
    updatedAt: 2,
  }
  const pinia = createPinia()
  // The area reloads backgrounds when it mounts. Let each load end before its
  // Pinia is destroyed.
  const pendingBackgroundLoads = trackPendingActions(pinia, (storeId, action) => storeId === 'background-entries' && action === 'initializeStore')
  onTestFinished(async () => {
    await expect.poll(pendingBackgroundLoads).toBe(0)
    disposePinia(pinia)
  })
  pinia.state.value = {
    'chat-session-selection': { activeSessionId: 'session-b' },
    'chat-session': {
      sessionMetas: { 'session-a': sessionA, 'session-b': sessionB },
      sessionMessages: {
        'session-a': [{ id: 'system-a', role: 'system', content: 'session A prompt' }],
        'session-b': [{ id: 'system', role: 'system', content: 'system prompt' }],
      },
    },
  }
  // The consciousness store reads these keys when the area first uses it.
  seedProfileSetting('consciousness.active-provider', options.providerConfigured === false ? '' : 'openai')
  seedProfileSetting('consciousness.active-model', options.providerConfigured === false ? '' : 'gpt-test')
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/settings/providers', component: { template: '<div />' } },
    ],
  })
  await router.push('/')
  await router.isReady()

  // These surfaces fill an app window. An auto-sized host lets percentage heights
  // depend on the composer that ResizeObserver is measuring.
  const container = document.createElement('div')
  container.style.cssText = 'position: relative; width: 100vw; height: 100vh;'
  document.body.appendChild(container)
  onTestFinished(() => container.remove())

  const screen = await render(component, {
    container,
    baseElement: document.body,
    global: { plugins: [pinia, PiniaColada, createTestI18n(), router] },
  })
  onTestFinished(() => screen.unmount())
  await expect.element(screen.getByRole('textbox')).toBeVisible()

  return {
    chat: useChatStore(pinia),
    chatSession: useChatSessionStore(pinia),
    chatStream: useChatStreamStore(pinia),
    tools: useLlmToolsStore(pinia),
    stageModel: useSettingsStageModel(pinia),
    router,
    screen,
  }
}

async function submitDraft(screen: Awaited<ReturnType<typeof renderArea>>['screen'], draft: string) {
  const input = screen.getByRole('textbox')
  await userEvent.fill(input, draft)
  await userEvent.click(input)
  await userEvent.keyboard('{Enter}')
  return input
}

async function attachImages(screen: Awaited<ReturnType<typeof renderArea>>['screen'], count: number) {
  const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input)
    throw new Error('Expected the chat image input.')

  const transfer = new DataTransfer()
  for (let index = 0; index < count; index++) {
    transfer.items.add(new File([`image-${index}`], `image-${index}.png`, { type: 'image/png' }))
  }

  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))

  await vi.waitFor(() => {
    expect(screen.container.querySelectorAll('img[src^="blob:"]')).toHaveLength(count)
  })
}

function dispatchHorizontalPan(element: HTMLElement, deltaX = 60) {
  element.dispatchEvent(new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    deltaX,
    deltaY: 2,
  }))
}

async function expectElectronReplyBubble(screen: Awaited<ReturnType<typeof renderArea>>['screen']) {
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[data-swipeable]')).not.toBeNull()
  })

  const input = screen.getByRole('textbox').element() as HTMLTextAreaElement
  const bubble = input.parentElement
  const swipeSurface = screen.container.querySelector<HTMLElement>('[data-swipeable]')
  expect(bubble).not.toBeNull()
  expect(swipeSurface).not.toBeNull()
  if (!bubble || !swipeSurface)
    throw new Error('Expected the message input bubble and a swipe surface.')

  const collapsedHeight = bubble.getBoundingClientRect().height
  dispatchHorizontalPan(swipeSurface)

  await vi.waitFor(() => {
    const cancelButton = bubble.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
    expect(cancelButton?.parentElement?.getAttribute('aria-hidden')).toBe('false')
    expect(bubble.getBoundingClientRect().height).toBeGreaterThan(collapsedHeight)
  })

  expect(getComputedStyle(input).backgroundColor).toBe('rgba(0, 0, 0, 0)')
  expect(getComputedStyle(bubble).backgroundColor).toBe('rgba(0, 0, 0, 0)')

  const cancelButton = bubble.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
  const replyTransition = cancelButton?.parentElement?.parentElement
  expect(replyTransition).not.toBeNull()
  expect(cancelButton).not.toBeNull()
  if (!replyTransition || !cancelButton)
    throw new Error('Expected the reply transition and cancel button.')

  expect(Number.parseFloat(getComputedStyle(replyTransition).transitionDuration)).toBeGreaterThan(0)
  await Promise.all(replyTransition.getAnimations().map(animation => animation.finished))
  const expandedHeight = bubble.getBoundingClientRect().height
  cancelButton.click()
  await nextTick()
  expect(cancelButton.parentElement?.getAttribute('aria-hidden')).toBe('true')
  expect(bubble.getBoundingClientRect().height).toBeGreaterThan(collapsedHeight)
  expect(bubble.getBoundingClientRect().height).toBeCloseTo(expandedHeight, 0)

  // Hold the collapse at its midpoint. A poll for a height between the two ends finds none
  // when the browser stalls for longer than the transition.
  const collapse = replyTransition.getAnimations()
    .find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'max-height')
  if (!collapse)
    throw new Error('Expected the reply preview to animate closed.')
  collapse.pause()
  collapse.currentTime = Number(collapse.effect?.getComputedTiming().duration) / 2
  const midpointHeight = bubble.getBoundingClientRect().height
  expect(midpointHeight).toBeGreaterThan(collapsedHeight)
  expect(midpointHeight).toBeLessThan(expandedHeight)
  collapse.play()

  await vi.waitFor(() => {
    expect(bubble.getBoundingClientRect().height).toBeCloseTo(collapsedHeight, 0)
  })
}

describe('interactive area synchronized state', () => {
  // https://github.com/moeru-ai/airi/issues/3655
  it('reports only the session shown by this chat for Push to Talk (Issue #3655)', async () => {
    const reports: string[] = []
    onTestFinished(useElectronEventaContext().value.on(electronChatSessionShown, ({ body }) => {
      if (body !== undefined)
        reports.push(body)
    }))
    const { screen, chatSession } = await renderArea()
    expect(reports.at(-1)).toBe('session-b')

    chatSession.activeSessionId = 'session-a'
    await nextTick()
    expect(reports.at(-1)).toBe('session-a')

    await screen.rerender({ chatVisible: false })
    expect(reports.at(-1)).toBe('')
    await screen.rerender({ chatVisible: true })
    expect(reports.at(-1)).toBe('session-a')
    screen.unmount()
    expect(reports.at(-1)).toBe('')
  })

  beforeEach(async () => {
    await page.viewport(1280, 720)
  })

  it('keeps the confirmed Computer Use Full grant for the selected conversation across messages', async () => {
    const { chat, chatSession, screen, tools } = await renderArea()
    const send = vi.spyOn(chat, 'submit').mockResolvedValue({ sessionId: 'session-b', messageId: 'message-1' })
    const modes = new Map<string, 'ask' | 'full'>()
    sessionApprovalGrantInvoke.mockReset().mockImplementation(async ({ sessionId, lane, mode }: { sessionId: string, lane: 'terminal' | 'computer_use', mode?: 'ask' | 'auto' | 'full' }) => {
      const key = `${sessionId}:${lane}`
      if (mode === 'ask')
        modes.set(key, 'ask')
      else if (mode === 'full')
        modes.set(key, 'full')
      return modes.get(key) ?? 'ask'
    })
    sessionApprovalDetailsInvoke.mockReset().mockImplementation(async ({ sessionId, lane }: { sessionId: string, lane: 'terminal' | 'computer_use' }) => ({ mode: modes.get(`${sessionId}:${lane}`) ?? 'ask' }))
    const toolButton = screen.getByRole('button', { name: 'tamagotchi.stage.chat-window.computer-tools.label' })
    const activeButton = screen.getByRole('button', { name: 'tamagotchi.stage.chat-window.computer-tools.approval-active' })
    await toolButton.click()
    await expect.element(screen.getByText('tamagotchi.stage.chat-window.computer-tools.desktop-off')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    tools.addTools(
      { id: 'mcp:computer_act', name: 'computer_act', inputSchema: { schema: { type: 'object' } }, execute: async () => '' },
      { id: 'mcp:computer_observe', name: 'computer_observe', inputSchema: { schema: { type: 'object' } }, execute: async () => '' },
    )
    await toolButton.click()
    await expect.element(screen.getByText('tamagotchi.stage.chat-window.computer-tools.desktop-off')).not.toBeInTheDocument()
    const fullGrant = screen.getByTestId('approval-computer_use-full')
    await expect.element(fullGrant).toHaveAttribute('aria-checked', 'false')
    // The first switch to Full opens its note in the menu. Full applies after the owner agrees.
    await fullGrant.click()
    await expect.element(screen.getByTestId('approval-computer_use-consent')).toBeVisible()
    await expect.element(fullGrant).toHaveAttribute('aria-checked', 'false')
    await screen.getByTestId('approval-computer_use-approve').click()
    await expect.element(fullGrant).toHaveAttribute('aria-checked', 'true')
    await userEvent.keyboard('{Escape}')
    await submitDraft(screen, 'Read the local time')
    await expect.element(activeButton).toBeVisible()
    await submitDraft(screen, 'Read the local time again')
    await expect.poll(() => send.mock.calls.length).toBe(2)
    const changes = () => sessionApprovalGrantInvoke.mock.calls.map(([input]) => input).filter(input => input.mode !== undefined)
    expect(changes()).toEqual([{ sessionId: 'session-b', lane: 'computer_use', mode: 'full', token: 'preview-token' }])
    chatSession.activeSessionId = 'session-a'
    await expect.element(toolButton).toBeVisible()
    chatSession.activeSessionId = 'session-b'
    await expect.element(activeButton).toBeVisible()
    await activeButton.click()
    await expect.element(fullGrant).toHaveAttribute('aria-checked', 'true')
    const askGrant = screen.getByTestId('approval-computer_use-ask')
    await askGrant.click()
    await expect.element(fullGrant).toHaveAttribute('aria-checked', 'false')
    expect(changes()).toEqual([{ sessionId: 'session-b', lane: 'computer_use', mode: 'full', token: 'preview-token' }, { sessionId: 'session-b', lane: 'computer_use', mode: 'ask' }])
  })

  it('lets the owner select multiple task apps and add a custom app before turning on Computer Use Auto', async () => {
    const { screen, tools } = await renderArea()
    let storedDetails: { mode: 'ask' | 'auto' | 'full', appName?: string, allowedApps?: string[] } = { mode: 'ask' }
    sessionApprovalPreviewInvoke.mockReset().mockImplementation(async ({ allowedApps }: { allowedApps?: string[] }) => ({
      token: allowedApps?.length ? 'preview-token-multi' : 'preview-token-initial',
      appName: 'Notes',
      ...(allowedApps?.length ? { allowedApps } : {}),
      availableApps: ['Notes', 'Google Chrome'],
    }))
    sessionApprovalGrantInvoke.mockReset().mockImplementation(async ({ mode, allowedApps }: { mode: 'ask' | 'auto' | 'full', allowedApps?: string[] }) => {
      storedDetails = { mode, appName: 'Notes', ...(allowedApps?.length ? { allowedApps } : {}) }
      return mode
    })
    sessionApprovalDetailsInvoke.mockReset().mockImplementation(async ({ lane }: { lane: 'terminal' | 'computer_use' }) => lane === 'computer_use' ? storedDetails : { mode: 'ask' })

    tools.addTools(
      { id: 'mcp:computer_act', type: 'function', function: { name: 'computer_act', parameters: { type: 'object' } }, execute: async () => '' },
      { id: 'mcp:computer_observe', type: 'function', function: { name: 'computer_observe', parameters: { type: 'object' } }, execute: async () => '' },
    )

    await screen.getByRole('button', { name: 'tamagotchi.stage.chat-window.computer-tools.label' }).click()
    await screen.getByTestId('approval-computer_use-auto').click()
    await expect.element(screen.getByTestId('approval-computer_use-apps-list')).toBeVisible()

    await screen.getByTestId('approval-computer_use-app-1').click()
    await screen.getByTestId('approval-computer_use-add-app-input').fill('Code.exe')
    await screen.getByTestId('approval-computer_use-add-app-btn').click()
    await screen.getByTestId('approval-computer_use-approve').click()

    await expect.poll(() => storedDetails.mode).toBe('auto')
    expect(sessionApprovalPreviewInvoke).toHaveBeenLastCalledWith({
      sessionId: 'session-b',
      lane: 'computer_use',
      mode: 'auto',
      allowedApps: ['Notes', 'Google Chrome', 'Code.exe'],
    })
    expect(sessionApprovalGrantInvoke).toHaveBeenCalledWith({
      sessionId: 'session-b',
      lane: 'computer_use',
      mode: 'auto',
      token: 'preview-token-multi',
      allowedApps: ['Notes', 'Google Chrome', 'Code.exe'],
    })
    await expect.element(screen.getByTestId('approval-computer_use-edit-apps')).toBeVisible()
  })

  it('centers the mobile textarea when no reply preview is visible', async () => {
    // ROOT CAUSE:
    //
    // Without a reply preview, the 40px bubble has spare height around its
    // 32px textarea and borders. Before the fix, justify-end put all spare
    // height above the textarea: 6px above and 2px below.
    //
    // We fixed this with justify-center. The empty and single-line textarea
    // now has 4px on each side, and multiline input stays centered.
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const bubble = screen.getByTestId('mobile-input-bubble').element()
    const input = screen.getByRole('textbox')

    for (const draft of ['', 'Hello', 'First line\nSecond line', '']) {
      await input.fill(draft)
      await expect.poll(() => {
        const outer = bubble.getBoundingClientRect()
        const inner = input.element().getBoundingClientRect()
        return Math.abs((inner.top - outer.top) - (outer.bottom - inner.bottom))
      }).toBeLessThanOrEqual(1)
    }
  })

  // Images are attached from the add menu, so its button takes the place of the attachment control.
  it('places the mobile add control beside the input bubble', async () => {
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const bubble = screen.getByTestId('mobile-input-bubble').element()
    const attach = screen.getByRole('button', { name: 'stage.chat.composer.add' }).element()
    expect(bubble.contains(attach)).toBe(false)
    expect(attach.getBoundingClientRect().right).toBeLessThan(bubble.getBoundingClientRect().left)
    expect(attach.getBoundingClientRect().bottom).toBe(bubble.getBoundingClientRect().bottom)
  })

  it('opens mobile settings from an icon-only header and restores focus', async () => {
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const trigger = screen.getByRole('button', { name: 'stage.mobile-tools.menu', exact: true })
    const bounds = trigger.element().getBoundingClientRect()
    expect(bounds.width).toBeGreaterThanOrEqual(44)
    expect(bounds.height).toBeGreaterThanOrEqual(44)
    expect(bounds.right).toBeLessThanOrEqual(390)
    expect(bounds.left).toBeGreaterThan(300)
    expect(bounds.top).toBeLessThan(40)
    expect(trigger.element().textContent?.trim()).toBe('')
    await expect.element(screen.getByTestId('speech-mute-button')).not.toBeInTheDocument()

    await trigger.click()
    await expect.element(screen.getByRole('dialog', { name: 'stage.mobile-tools.title' })).toBeVisible()
    await expect.element(screen.getByText('stage.mobile-tools.sign-in', { exact: true })).toBeVisible()
    const account = screen.getByRole('button', { name: 'stage.mobile-tools.sign-in stage.mobile-tools.account-description' }).element()
    const actions = account.parentElement!
    const accountContent = account.querySelector<HTMLElement>('.basic-button-content')
    // https://github.com/moeru-ai/airi/pull/2864
    // ROOT CAUSE:
    // The account card added padding and an avatar, but assertions kept the old geometry.
    // Compare the content with the available width and retain touch-target and alignment checks.
    expect(accountContent).not.toBeNull()
    const accountStyle = getComputedStyle(account)
    const contentWidth = account.clientWidth - Number.parseFloat(accountStyle.paddingLeft) - Number.parseFloat(accountStyle.paddingRight)
    expect(account.getBoundingClientRect().left).toBe(actions.getBoundingClientRect().left)
    expect(accountContent!.getBoundingClientRect().width).toBe(contentWidth)
    expect(account.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    expect(account.querySelector('[data-avatar-fallback]')).not.toBeNull()
    await expect.element(screen.getByText('stage.mobile-tools.cleanup', { exact: true })).not.toBeInTheDocument()
    await expect.element(screen.getByRole('slider', { name: 'stage.mobile-tools.character-voice' })).toBeVisible()
    const mute = screen.getByRole('button', { name: 'stage.speech-output.mute', exact: true })
    await mute.click()
    await expect.element(screen.getByRole('button', { name: 'stage.speech-output.unmute', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Close', exact: true })).not.toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await expect.element(trigger).toHaveFocus()
  })

  it('removes the clear-messages action from desktop chat surfaces', async () => {
    for (const component of [InteractiveArea, SharedInteractiveArea]) {
      const { screen } = await renderArea(component)
      expect(screen.container.querySelector('[class*="trash-bin-2-bold-duotone"]')).toBeNull()
      screen.unmount()
    }
  })

  it('places the button of the characters and chats drawer opposite settings in the mobile header', async () => {
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const composer = screen.getByTestId('mobile-message-composer').element()
    const conversations = screen.getByTestId('contacts-drawer-button').element()
    const bounds = conversations.getBoundingClientRect()
    const settingsBounds = screen.getByTestId('mobile-settings-button').element().getBoundingClientRect()
    expect(composer.contains(conversations)).toBe(false)
    expect(bounds.left).toBe(12)
    expect(bounds.top).toBe(settingsBounds.top)
    expect(bounds.width).toBe(44)
    expect(bounds.height).toBe(44)
    expect(bounds.left).toBe(390 - settingsBounds.right)
    // The button shows the avatar of the current character. The middle of the header names the character.
    await expect.element(screen.getByTestId('active-character-name')).toBeVisible()
    await screen.getByTestId('contacts-drawer-button').click()
    await expect.element(screen.getByRole('dialog')).toBeVisible()
  })

  it('uses the full mobile width for chat history after removing the action rail', async () => {
    // ROOT CAUSE:
    //
    // The removed right action rail left a fixed 3.5rem reservation on the
    // chat history. Long messages and the scrollbar still stopped before the
    // right edge even though the controls no longer occupied that space.
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const history = screen.container.querySelector<HTMLElement>('.chat-history')

    expect(history).not.toBeNull()
    expect(history!.getBoundingClientRect().width).toBe(390)
  })

  it('opens view controls on the stage and closes them from the top right', async () => {
    await page.viewport(390, 844)
    const viewControl = useL2dViewControl()
    viewControl.viewControlsEnabled.value = false

    const { screen, stageModel } = await renderArea(MobileInteractiveArea)
    stageModel.setStageModelRenderer('live2d')

    await screen.getByTestId('mobile-settings-button').click()
    await screen.getByRole('button', { name: 'stage.mobile-tools.view', exact: true }).click()

    await expect.element(screen.getByRole('dialog', { name: 'stage.mobile-tools.title' })).not.toBeInTheDocument()
    await expect.element(screen.getByTestId('mobile-message-composer')).not.toBeVisible()
    await expect.element(screen.getByTestId('contacts-drawer-button')).not.toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'settings.pages.models.editor.tools.size', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'settings.pages.models.editor.tools.position', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('slider', { name: 'settings.pages.models.editor.tools.size', exact: true })).toBeVisible()

    const close = screen.getByTestId('view-controls-close-button').element()
    // ROOT CAUSE:
    //
    // The drawer suppressed focus restoration before emitting the mode change,
    // but the Stage did not move focus into the newly rendered controls.
    await expect.element(screen.getByTestId('view-controls-close-button')).toHaveFocus()
    expect(close.getBoundingClientRect().right).toBe(378)
    expect(close.getBoundingClientRect().top).toBe(12)
    const toolbar = screen.getByTestId('view-controls-toolbar').element()
    // ROOT CAUSE:
    //
    // The placement panel supplies its own side margins. The toolbar adds the display cutout insets.
    expect(toolbar.classList).toContain('pl-[env(safe-area-inset-left)]')
    expect(toolbar.classList).toContain('pr-[env(safe-area-inset-right)]')

    await screen.getByRole('button', { name: 'stage.mobile-tools.close-view', exact: true }).click()

    await expect.element(screen.getByTestId('mobile-message-composer')).toBeVisible()
    await expect.element(screen.getByTestId('contacts-drawer-button')).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'settings.pages.models.editor.tools.size', exact: true })).not.toBeInTheDocument()
    // ROOT CAUSE:
    //
    // Closing view mode removed its focused header without moving focus to the
    // newly mounted normal header, so keyboard users fell back to the document body.
    await expect.element(screen.getByTestId('mobile-settings-button')).toHaveFocus()
    expect(viewControl.viewControlsEnabled.value).toBe(false)
  })

  it('closes view controls with Escape and restores focus', async () => {
    // ROOT CAUSE:
    //
    // Moving view controls out of the dismissible drawer removed its Escape
    // behavior, leaving keyboard users in the focused Stage mode.
    await page.viewport(390, 844)
    const { screen, stageModel } = await renderArea(MobileInteractiveArea)
    stageModel.setStageModelRenderer('live2d')

    await screen.getByTestId('mobile-settings-button').click()
    await screen.getByRole('button', { name: 'stage.mobile-tools.view', exact: true }).click()
    await expect.element(screen.getByTestId('view-controls-close-button')).toHaveFocus()
    await userEvent.keyboard('{Escape}')

    await expect.element(screen.getByTestId('mobile-message-composer')).toBeVisible()
    await expect.element(screen.getByTestId('view-controls-close-button')).not.toBeInTheDocument()
    await expect.element(screen.getByTestId('mobile-settings-button')).toHaveFocus()
  })

  it('exits view controls when the active renderer changes', async () => {
    // ROOT CAUSE:
    //
    // Mobile view mode combined both renderer flags. After a renderer switch,
    // the previous flag kept the chat hidden while the new renderer had no controls.
    // The active renderer now owns the visible mode, and transitions clear stale flags.
    await page.viewport(390, 844)
    const live2dViewControl = useL2dViewControl()
    const threeViewControl = useThreeViewControl()
    const { screen, stageModel } = await renderArea(MobileInteractiveArea)
    stageModel.setStageModelRenderer('live2d')

    await screen.getByTestId('mobile-settings-button').click()
    await screen.getByRole('button', { name: 'stage.mobile-tools.view', exact: true }).click()
    await expect.element(screen.getByTestId('view-controls-close-button')).toBeVisible()

    stageModel.setStageModelRenderer('vrm')

    await expect.element(screen.getByTestId('mobile-message-composer')).toBeVisible()
    await expect.element(screen.getByTestId('view-controls-close-button')).not.toBeInTheDocument()
    expect(live2dViewControl.viewControlsEnabled.value).toBe(false)
    expect(threeViewControl.viewControlsEnabled.value).toBe(false)
    await expect.element(screen.getByTestId('mobile-settings-button')).toHaveFocus()
  })

  it('shows all five mobile view controls for VRM models', async () => {
    await page.viewport(390, 844)
    const { screen, stageModel } = await renderArea(MobileInteractiveArea)
    stageModel.setStageModelRenderer('vrm')

    await screen.getByTestId('mobile-settings-button').click()
    await screen.getByRole('button', { name: 'stage.mobile-tools.view', exact: true }).click()

    await expect.element(screen.getByRole('button', { name: 'X', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Y', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Z', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Dis', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'FOV', exact: true })).toBeVisible()

    await screen.getByTestId('view-controls-close-button').click()
  })

  it('keeps the mobile input width stable when the send action appears', async () => {
    await page.viewport(390, 844)
    const { screen } = await renderArea(MobileInteractiveArea)
    const bubble = screen.getByTestId('mobile-input-bubble').element()
    const input = screen.getByRole('textbox').element()
    // ROOT CAUSE:
    //
    // A focused composer expands, and its padding has a transition of 250ms. The width was read before the focus, so a
    // slow run compared it with a width in the middle of that transition.
    //
    // We fixed this by waiting until the focused composer is fully expanded.
    const composer = bubble.parentElement!
    await userEvent.click(input)
    await expect.poll(() => getComputedStyle(composer).paddingLeft).toBe('12px')
    const emptyWidth = bubble.getBoundingClientRect().width

    await userEvent.fill(input, 'hi')
    const send = screen.getByRole('button', { name: 'stage.chat.actions.send' }).element()
    await expect.poll(() => input.getBoundingClientRect().height).toBe(32)
    expect(bubble.getBoundingClientRect().width).toBe(emptyWidth)
    expect(send.getBoundingClientRect().height).toBe(40)
    expect(bubble.getBoundingClientRect().bottom).toBe(send.getBoundingClientRect().bottom)
    const bubbleBounds = bubble.getBoundingClientRect()
    const inputBounds = input.getBoundingClientRect()
    expect(inputBounds.top - bubbleBounds.top).toBe(bubbleBounds.bottom - inputBounds.bottom)
  })

  it('closes mobile settings before requesting sign-in', async () => {
    let openDialogAtSignIn = true
    const authorize = vi.fn<AuthorizationHandler>(async () => {
      openDialogAtSignIn = document.querySelector('[role="dialog"][data-state="open"]') !== null
    })
    registerAuthorizationHandler(authorize)
    try {
      const { screen } = await renderArea(MobileInteractiveArea)
      await screen.getByTestId('mobile-settings-button').click()
      await screen.getByRole('button', { name: 'stage.mobile-tools.sign-in stage.mobile-tools.account-description' }).click()
      await expect.poll(() => authorize.mock.calls.length).toBe(1)
      expect(openDialogAtSignIn).toBe(false)
      await expect.element(screen.getByRole('dialog', { name: 'stage.mobile-tools.title' })).not.toBeInTheDocument()
    }
    finally {
      registerAuthorizationHandler(browserAuthorizationHandler)
    }
  })

  // Hearing details moved from the composer drawer into settings. The composer keeps only the voice input mode.
  it('opens Hearing settings from the mobile settings drawer', async () => {
    const { screen } = await renderArea(MobileInteractiveArea)
    expect(screen.container.querySelector('[data-testid="mobile-voice-button"]')).toBeNull()
    await screen.getByTestId('mobile-settings-button').click()
    const hearing = screen.getByTestId('mobile-hearing-settings')
    await expect.element(hearing).toBeVisible()
    await expect.element(hearing).toHaveAttribute('href', '/settings/modules/hearing')
  })

  it('expands the Electron input bubble around a reply preview', async () => {
    const { chatSession, screen } = await renderArea()
    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = [{ id: 'reply-target', role: 'user', content: 'Reply target' }]
    })

    await expectElectronReplyBubble(screen)
  })

  // https://github.com/moeru-ai/airi/pull/2489#discussion_r3966523188
  // ROOT CAUSE:
  //
  // Clearing a reply hid the still-mounted preview without moving focus from
  // its cancel button. Keyboard focus then remained in an aria-hidden subtree.
  //
  // Each composer owner now clears the reply and restores focus to its input.
  it('restores composer focus after a keyboard user cancels a reply', async () => {
    const { chatSession, screen } = await renderArea()
    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = [{ id: 'reply-target', role: 'user', content: 'Reply target' }]
    })

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-swipeable]')).not.toBeNull()
    })
    const swipeable = screen.container.querySelector<HTMLElement>('[data-swipeable]')
    if (!swipeable)
      throw new Error('Expected a swipeable message.')

    dispatchHorizontalPan(swipeable)
    await vi.waitFor(() => {
      const button = screen.container.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
      expect(button?.parentElement?.getAttribute('aria-hidden')).toBe('false')
    })
    const cancelButton = screen.container.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
    if (!cancelButton)
      throw new Error('Expected a reply cancel button.')
    cancelButton.focus()
    expect(document.activeElement).toBe(cancelButton)

    await userEvent.keyboard('{Enter}')

    await expect.element(screen.getByRole('textbox')).toHaveFocus()
    expect(cancelButton.closest('[aria-hidden="true"]')).not.toBeNull()
  })

  it('sends the Electron reply as a native message relation', async () => {
    const { chat, chatSession, screen } = await renderArea()
    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = [{ id: 'reply-target', role: 'user', content: 'Reply target' }]
    })
    const send = vi.spyOn(chat, 'submit').mockResolvedValueOnce({ messageId: 'message-1', sessionId: 'session-b' })

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-swipeable]')).not.toBeNull()
    })
    const swipeRoot = screen.container.querySelector<HTMLElement>('[data-swipeable]')
    if (!swipeRoot)
      throw new Error('Expected a message swipe root.')

    dispatchHorizontalPan(swipeRoot)
    await vi.waitFor(() => {
      const cancelButton = screen.container.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
      expect(cancelButton?.parentElement?.getAttribute('aria-hidden')).toBe('false')
    })
    await submitDraft(screen, 'My answer')

    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'session-b',
        text: 'My answer',
        replyToMessageId: 'reply-target',
      }))
    })
  })

  it('keeps the draft and offers provider settings when no chat provider is configured', async () => {
    const { chat, screen } = await renderArea(InteractiveArea, { providerConfigured: false })
    const send = vi.spyOn(chat, 'submit')

    const input = await submitDraft(screen, 'Hello')

    await expect.element(screen.getByText('stage.chat.provider-configuration.action')).toBeVisible()
    await expect.element(input).toHaveValue('Hello')
    expect(send).not.toHaveBeenCalled()

    await screen.getByText('stage.chat.provider-configuration.action').click()
    expect(openSettings).toHaveBeenCalledWith({ route: '/settings/providers' })
  })

  // ROOT CAUSE:
  //
  // If no chat provider was selected, the web and mobile composers sent the draft.
  // The chat store then threw, and the history showed the raw error text.
  //
  // We fixed this by sharing the Electron setup callout and readiness check in all composers.
  it.each([
    ['mobile', MobileInteractiveArea],
    ['web', SharedInteractiveArea],
  ] as const)('keeps the draft and offers provider settings in %s when no chat provider is configured', async (_name, component) => {
    const { chat, router, screen } = await renderArea(component, { providerConfigured: false })
    const send = vi.spyOn(chat, 'submit')

    const input = await submitDraft(screen, 'Hello')

    await expect.element(screen.getByText('stage.chat.provider-configuration.action')).toBeVisible()
    await expect.element(input).toHaveValue('Hello')
    expect(send).not.toHaveBeenCalled()

    await screen.getByText('stage.chat.provider-configuration.action').click()
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/settings/providers'))
  })

  it('keeps the draft when a fold or a resize replaces the layout', async () => {
    // ROOT CAUSE:
    //
    // Each layout created a composer, and unfolding a device replaces one layout with the other.
    //
    // Before the fix, the new layout started with an empty draft.
    //
    // We fixed this by moving the composer to a store that outlives both layouts.
    const layoutSwitch = defineComponent({
      props: { mobile: { type: Boolean, default: true } },
      setup: props => () => h(props.mobile ? MobileInteractiveArea : SharedInteractiveArea),
    })
    const { screen } = await renderArea(layoutSwitch)
    await screen.getByRole('textbox').fill('typed on the outer display')

    await screen.rerender({ mobile: false })
    await expect.element(screen.getByRole('textbox')).toHaveValue('typed on the outer display')

    await screen.rerender({ mobile: true })
    await expect.element(screen.getByRole('textbox')).toHaveValue('typed on the outer display')
  })

  // https://github.com/moeru-ai/airi/pull/2399
  it('keeps the input visible when a short window contains many attachments', async () => {
    // ROOT CAUSE:
    //
    // The composer used its full intrinsic height in the fixed chat grid.
    // Multiple attachment rows could exceed the window height, which moved
    // the input below the clipped grid boundary.
    const { screen } = await renderArea()
    const layout = screen.getByTestId('chat-viewport-layout').element() as HTMLElement
    layout.style.height = '240px'
    layout.style.width = '320px'

    await attachImages(screen, 4)

    const input = screen.getByRole('textbox').element() as HTMLTextAreaElement
    const layoutRect = layout.getBoundingClientRect()
    const inputRect = input.getBoundingClientRect()

    expect(inputRect.top).toBeGreaterThanOrEqual(layoutRect.top)
    expect(inputRect.bottom).toBeLessThanOrEqual(layoutRect.bottom)
  })

  it('waits for an image that is still being read before it captures a mode switch draft', async () => {
    // ROOT CAUSE:
    //
    // The draft for a chat mode switch was captured at once. An image that
    // was still being read had not joined the attachments, and the switch
    // closed the window that was reading it.
    //
    // The capture now waits until no image is being read.
    let area: InstanceType<typeof InteractiveArea> | undefined
    const { screen } = await renderArea(defineComponent({
      setup: () => () => h(InteractiveArea, {
        ref: (instance) => {
          area = (instance ?? undefined) as InstanceType<typeof InteractiveArea> | undefined
        },
      }),
    }))
    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input || !area)
      throw new Error('Expected the chat image input and the composer.')

    const transfer = new DataTransfer()
    transfer.items.add(new File(['image'], 'image.png', { type: 'image/png' }))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    const draft = await area.snapshotDraft()

    expect(draft?.attachments).toEqual([{ data: btoa('image'), mimeType: 'image/png', name: 'image.png' }])
  })

  it('restores the text, reply target and images of a mode switch draft', async () => {
    let area: InstanceType<typeof InteractiveArea> | undefined
    await renderArea(defineComponent({
      setup: () => () => h(InteractiveArea, {
        ref: (instance) => {
          area = (instance ?? undefined) as InstanceType<typeof InteractiveArea> | undefined
        },
      }),
    }))
    if (!area)
      throw new Error('Expected the composer.')
    const draft = {
      sessionId: 'session-b',
      text: 'unsent',
      replyTarget: { label: 'You', message: { id: 'reply-target', role: 'user' as const, content: 'Reply target' } },
      attachments: [{ data: btoa('image'), mimeType: 'image/png', name: 'image.png' }],
    }

    await expect(area.restoreDraft(draft)).resolves.toBe(true)
    const captured = await area.snapshotDraft()

    expect(captured).toEqual(draft)
  })

  it('carries the shown conversation through a mode switch with an empty composer', async () => {
    // ROOT CAUSE:
    //
    // A new window starts on the conversation saved for the character. A
    // switch carried the shown one only in a typed draft, and the restore
    // waited for the user to pick it, so the previous window stayed.
    //
    // The switch always carries the conversation, and the restore opens it.
    let area: InstanceType<typeof InteractiveArea> | undefined
    const { chatSession } = await renderArea(defineComponent({
      setup: () => () => h(InteractiveArea, {
        ref: (instance) => {
          area = (instance ?? undefined) as InstanceType<typeof InteractiveArea> | undefined
        },
      }),
    }))
    if (!area)
      throw new Error('Expected the composer.')

    expect(await area.snapshotDraft()).toMatchObject({ sessionId: 'session-b', text: '', attachments: [] })

    await expect(area.restoreDraft({ sessionId: 'session-a', text: '', attachments: [] })).resolves.toBe(true)
    expect(chatSession.activeSessionId).toBe('session-a')

    await expect(area.restoreDraft({ sessionId: 'session-b', text: 'unsent', attachments: [] })).resolves.toBe(true)
    expect(chatSession.activeSessionId).toBe('session-b')
    expect((await area.snapshotDraft())?.text).toBe('unsent')
  })

  it('captures a reply picked from the history as a mode switch draft that can cross IPC', async () => {
    // The history hands out reactive message proxies. The draft crosses IPC
    // with structuredClone, which throws on a proxy, so the switch failed
    // whenever a reply was selected.
    let area: InstanceType<typeof InteractiveArea> | undefined
    const { chatSession, screen } = await renderArea(defineComponent({
      setup: () => () => h(InteractiveArea, {
        ref: (instance) => {
          area = (instance ?? undefined) as InstanceType<typeof InteractiveArea> | undefined
        },
      }),
    }))
    if (!area)
      throw new Error('Expected the composer.')
    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = [{ id: 'reply-target', role: 'user', content: 'Reply target' }]
    })
    await vi.waitFor(() => expect(screen.container.querySelector('[data-swipeable]')).not.toBeNull())
    dispatchHorizontalPan(screen.container.querySelector<HTMLElement>('[data-swipeable]')!)
    await vi.waitFor(() => {
      const cancelButton = screen.container.querySelector('[aria-label="stage.chat.reply.cancel"]')
      expect(cancelButton?.parentElement?.getAttribute('aria-hidden')).toBe('false')
    })

    const captured = await area.snapshotDraft()

    expect(captured?.replyTarget?.message.id).toBe('reply-target')
    expect(() => structuredClone(captured)).not.toThrow()
  })

  // https://github.com/moeru-ai/airi/pull/2399
  it('connects the production history viewport to the fixed composer', async () => {
    // ROOT CAUSE:
    //
    // Isolated layout tests used hand-built history and scrollbar elements.
    // Those tests could pass after the production history stopped using the
    // Reka viewport or moved the composer into the scroll owner.
    const { chatSession, screen } = await renderArea()
    const layout = screen.getByTestId('chat-viewport-layout').element() as HTMLElement
    layout.style.height = '320px'
    layout.style.width = '320px'

    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = Array.from({ length: 100 }, (_, index) => ({
        id: `message-${index}`,
        role: 'user',
        content: `Message ${index}`,
        createdAt: index,
      }))
    })

    const viewport = screen.container.querySelector<HTMLElement>('.chat-history-list')
    const composer = screen.getByTestId('chat-composer-layer').element() as HTMLElement
    const input = screen.getByRole('textbox').element() as HTMLTextAreaElement
    expect(viewport).not.toBeNull()
    if (!viewport)
      throw new Error('Expected the production chat history viewport.')

    await vi.waitFor(() => {
      expect(viewport.matches('[data-reka-scroll-area-viewport]')).toBe(true)
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight)
    })

    expect(composer.contains(input)).toBe(true)
    const composerTop = composer.getBoundingClientRect().top
    viewport.scrollTop = 120
    viewport.dispatchEvent(new Event('scroll'))
    expect(composer.getBoundingClientRect().top).toBe(composerTop)

    const scrollOwners = [...layout.querySelectorAll<HTMLElement>('*')]
      .filter((element) => {
        return ['auto', 'scroll'].includes(getComputedStyle(element).overflowY)
          && element.scrollHeight > element.clientHeight
      })
    expect(scrollOwners).toEqual([viewport])
  })

  // https://github.com/moeru-ai/airi/actions/runs/34448585692/job/102804067154
  // ROOT CAUSE:
  //
  // The test scrolled as soon as the reply started to expand. Each later resize
  // queued a tail scroll, which could unmount the message selected by the test.
  // Virtua then retried that tail scroll when older rows were first measured.
  // Wait for the transition, measurements, and pending scroll before the jitter.
  // A slower transition exposes this race without depending on CI load.
  it.each(['200ms', '1s'])('keeps the history scrollport behind the floating composer (%s reply)', async (duration) => {
    const { chatSession, screen } = await renderArea()
    const layout = screen.getByTestId('chat-viewport-layout').element() as HTMLElement
    layout.style.height = '320px'
    layout.style.width = '320px'
    const history = screen.getByTestId('chat-history-layer').element() as HTMLElement
    const composer = screen.getByTestId('chat-composer-layer').element() as HTMLElement
    const viewport = screen.container.querySelector<HTMLElement>('.chat-history-list')
    expect(viewport).not.toBeNull()
    if (!viewport)
      throw new Error('Expected the production chat history viewport.')

    chatSession.$patch((state) => {
      state.sessionMessages['session-b'] = Array.from({ length: 100 }, (_, index) => ({
        id: `overlay-message-${index}`,
        role: 'user',
        content: `Overlay message ${index}`,
        createdAt: index,
      }))
    })

    await vi.waitFor(() => {
      expect(viewport.isConnected).toBe(true)
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight)
      expect(viewport.textContent).toContain('Overlay message 99')
    })

    const layoutRect = layout.getBoundingClientRect()
    const historyRect = history.getBoundingClientRect()
    const composerRect = composer.getBoundingClientRect()
    expect(historyRect.top).toBeCloseTo(layoutRect.top, 0)
    expect(historyRect.bottom).toBeCloseTo(layoutRect.bottom, 0)
    expect(composerRect.top).toBeLessThan(historyRect.bottom)

    await vi.waitFor(() => {
      const bottomPadding = Number.parseFloat(getComputedStyle(viewport).paddingBottom)
      const composerSpacerHeight = Number.parseFloat(getComputedStyle(viewport, '::after').height)
      expect(bottomPadding).toBeCloseTo(16, 0)
      expect(composerSpacerHeight).toBeGreaterThan(composerRect.height)
    })

    const replyTransition = composer.querySelector<HTMLElement>('[aria-label="stage.chat.reply.cancel"]')?.parentElement?.parentElement
    if (!replyTransition)
      throw new Error('Expected the reply transition.')
    replyTransition.style.transitionDuration = duration

    const collapsedComposerHeight = composer.getBoundingClientRect().height
    const collapsedComposerSpacerHeight = Number.parseFloat(getComputedStyle(viewport, '::after').height)
    const swipeSurface = screen.container.querySelector<HTMLElement>('[data-swipeable]')
    expect(swipeSurface).not.toBeNull()
    if (!swipeSurface)
      throw new Error('Expected a message swipe surface.')

    dispatchHorizontalPan(swipeSurface)

    await vi.waitFor(() => {
      const cancelButton = composer.querySelector<HTMLButtonElement>('[aria-label="stage.chat.reply.cancel"]')
      expect(cancelButton?.parentElement?.getAttribute('aria-hidden')).toBe('false')
      expect(composer.getBoundingClientRect().height).toBeGreaterThan(collapsedComposerHeight)
      expect(Number.parseFloat(getComputedStyle(viewport, '::after').height)).toBeGreaterThan(collapsedComposerSpacerHeight)
    })

    // Wait for the real transition and its ResizeObserver-driven tail scroll.
    await Promise.all(replyTransition.getAnimations().map(animation => animation.finished))
    await expect.poll(() => Number.parseFloat(getComputedStyle(layout).getPropertyValue('--chat-composer-height')))
      .toBeCloseTo(composer.getBoundingClientRect().height, 0)

    // Virtua's createScrollScheduler (virtua/src/core/driver.ts) retries on
    // measurements until 150ms pass. Require a quiet 200ms window before mounting
    // unmeasured older rows, which would otherwise restart that tail scroll.
    await vi.waitFor(async () => {
      const tailPosition = viewport.scrollTop
      const measuredScrollHeight = viewport.scrollHeight
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(viewport.scrollTop).toBe(tailPosition)
      expect(viewport.scrollHeight).toBe(measuredScrollHeight)
    })

    // A vertical wheel expresses reader intent and stops automatic tail following.
    viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -241 }))
    viewport.scrollTop = 241
    viewport.dispatchEvent(new Event('scroll'))
    await expect.poll(() => viewport.scrollTop).toBe(241)
    // scrollTop changes before Virtua replaces the mounted tail with this range.
    await expect.element(screen.getByText('Overlay message 99', { exact: true })).not.toBeInTheDocument()

    let messageBehindComposer: HTMLElement | undefined
    await vi.waitFor(() => {
      const currentComposerRect = composer.getBoundingClientRect()
      messageBehindComposer = Array.from(screen.container.querySelectorAll<HTMLElement>('.chat-message-item'))
        .filter(message => message.textContent?.includes('Overlay message'))
        .find((message) => {
          const messageRect = message.getBoundingClientRect()
          return messageRect.top < currentComposerRect.bottom && messageRect.bottom > currentComposerRect.top
        })
      expect(messageBehindComposer).toBeDefined()
    })
    if (!messageBehindComposer)
      throw new Error('Expected a mounted message behind the composer.')

    const targetText = messageBehindComposer.textContent
    const positionedScrollTop = viewport.scrollTop
    expect(positionedScrollTop).toBe(241)
    let targetWasUnmounted = false
    const targetObserver = new MutationObserver(() => {
      if (!messageBehindComposer?.isConnected)
        targetWasUnmounted = true
    })
    targetObserver.observe(viewport, { childList: true, subtree: true })
    onTestFinished(() => targetObserver.disconnect())

    viewport.scrollTop = positionedScrollTop + 1
    viewport.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(viewport.scrollTop).toBe(positionedScrollTop + 1)

    expect(messageBehindComposer.isConnected).toBe(true)
    expect(messageBehindComposer.textContent).toBe(targetText)

    viewport.scrollTop = positionedScrollTop
    viewport.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(viewport.scrollTop).toBe(positionedScrollTop)

    expect(messageBehindComposer.isConnected).toBe(true)
    expect(messageBehindComposer.textContent).toBe(targetText)

    viewport.scrollTop = positionedScrollTop - 1
    viewport.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(viewport.scrollTop).toBe(positionedScrollTop - 1)

    expect(messageBehindComposer.isConnected).toBe(true)
    expect(messageBehindComposer.textContent).toBe(targetText)

    viewport.scrollTop = positionedScrollTop
    viewport.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(viewport.scrollTop).toBe(positionedScrollTop)
    targetObserver.disconnect()

    expect(targetWasUnmounted).toBe(false)
    expect(messageBehindComposer.isConnected).toBe(true)
    expect(messageBehindComposer.textContent).toBe(targetText)
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743121861
  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743309235
  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743366443
  // ROOT CAUSE:
  //
  // Every layout passed one global foreground stream to ChatHistory.
  // A window on session B therefore showed session A's live response.
  //
  // We fixed this by storing one live message per active turn.
  // Each layout renders only its selected session's turn.
  it.each([
    ['desktop', InteractiveArea],
    ['mobile', MobileInteractiveArea],
    ['web', SharedInteractiveArea],
  ] as const)('renders only the selected session live response in %s for Issue #2085', async (_name, component) => {
    const { chat, chatStream, screen } = await renderArea(component)
    chat.$patch({ activeTurns: [{ sessionId: 'session-a', turnId: 'a' }, { sessionId: 'session-b', turnId: 'b' }], sending: true })
    chatStream.updateActiveTurns([
      { sessionId: 'session-a', turnId: 'a', message: { id: 'a', role: 'assistant', content: 'Other session response', slices: [{ type: 'text', text: 'Other session response' }], tool_results: [] } },
      { sessionId: 'session-b', turnId: 'b', message: { id: 'b', role: 'assistant', content: 'Selected session response', slices: [{ type: 'text', text: 'Selected session response' }], tool_results: [] } },
    ])
    await nextTick()
    await expect.element(screen.getByText('Selected session response')).toBeVisible()
    await expect.element(screen.getByText('Other session response')).not.toBeInTheDocument()
  })

  it('routes a stage-web send through the synchronized chat action', async () => {
    const { chat, screen } = await renderArea(SharedInteractiveArea)
    const send = vi.spyOn(chat, 'submit').mockResolvedValueOnce({ messageId: 'message-1', sessionId: 'session-b' })

    await submitDraft(screen, 'web follower message')

    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      attachments: [],
      messageId: expect.any(String),
      replyToMessageId: undefined,
      sessionId: 'session-b',
      text: 'web follower message',
    }))
  })

  it('routes a mobile send through the synchronized chat action', async () => {
    const { chat, screen } = await renderArea(MobileInteractiveArea)
    const send = vi.spyOn(chat, 'submit').mockResolvedValueOnce({ messageId: 'message-1', sessionId: 'session-b' })

    await submitDraft(screen, 'mobile follower message')

    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      attachments: [],
      messageId: expect.any(String),
      replyToMessageId: undefined,
      sessionId: 'session-b',
      text: 'mobile follower message',
    }))
  })

  it('opts the mobile composer out of browser form assistance', async () => {
    const { screen } = await renderArea(MobileInteractiveArea)
    const input = screen.getByRole('textbox').element() as HTMLTextAreaElement

    expect(input.getAttribute('autocomplete')).toBe('off')
    expect(input.getAttribute('autocapitalize')).toBe('off')
    expect(input.getAttribute('autocorrect')).toBe('off')
    expect(input.spellcheck).toBe(false)
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3755530944
  it('keeps a failed mobile draft out of a newly selected session for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Shared layouts restored a rejected send into their component-wide input
    // without checking whether the window still displayed the target session.
    const { chat, chatSession, screen } = await renderArea(MobileInteractiveArea)
    let rejectSend: ((error: Error) => void) | undefined
    vi.spyOn(chat, 'submit').mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSend = reject
    }))

    const input = await submitDraft(screen, 'mobile draft from B')
    chatSession.activeSessionId = 'session-a'
    rejectSend?.(new Error('send failed'))

    await expect.element(input).toHaveValue('')
  })

  it('does not restore a deleted-session draft in the shared chat widget', async () => {
    const { chat, screen } = await renderArea(SharedInteractiveArea)
    let rejectSend: ((error: Error) => void) | undefined
    vi.spyOn(chat, 'submit').mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSend = reject
    }))

    const input = await submitDraft(screen, 'deleted web draft')
    rejectSend?.(new Error('Chat session was removed before send completed'))

    await expect.element(input).toHaveValue('')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3628804992
  it('does not restore a failed draft into a newly selected session for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Failure recovery used the reactive selection instead of the session
    // captured by the send, so a late rejection could move a draft.
    const { chat, chatSession, screen } = await renderArea()
    let rejectSend: ((error: Error) => void) | undefined
    vi.spyOn(chat, 'submit').mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSend = reject
    }))

    const input = await submitDraft(screen, 'send from B')
    await expect.element(input).toHaveValue('')
    chatSession.activeSessionId = 'session-a'
    rejectSend?.(new Error('hydrate failed'))

    await expect.element(input).toHaveValue('')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3629004140
  it('restores a failed draft when its captured session is still active for Issue #2085', async () => {
    const { chat, screen } = await renderArea()
    vi.spyOn(chat, 'submit').mockRejectedValueOnce(new Error('send failed'))

    const input = await submitDraft(screen, 'retry this draft')
    await expect.element(input).toHaveValue('retry this draft')
  })

  it('keeps a newer draft when an earlier send fails', async () => {
    // ROOT CAUSE:
    //
    // Failure recovery replaced the textarea unconditionally. Text entered
    // while the request was pending was lost with its attachment previews.
    const { chat, screen } = await renderArea()
    let rejectSend: ((error: Error) => void) | undefined
    vi.spyOn(chat, 'submit').mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSend = reject
    }))

    const input = await submitDraft(screen, 'first draft')
    await userEvent.fill(input, 'newer draft')
    rejectSend?.(new Error('send failed'))

    await expect.element(input).toHaveValue('first draft\nnewer draft')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743366446
  it('discards a queued draft when deletion cancels its send for Issue #2085', async () => {
    const { chat, screen } = await renderArea()
    let rejectSend: ((error: Error) => void) | undefined
    vi.spyOn(chat, 'submit').mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSend = reject
    }))

    const input = await submitDraft(screen, 'discard this deleted draft')
    rejectSend?.(new Error('Chat session was reset before send could start'))

    await expect.element(input).toHaveValue('')
  })
})
