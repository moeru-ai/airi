<script setup lang="ts">
import type { ApprovalGrantDetails, ApprovalGrantMode, TurboLane } from '../../shared/eventa/terminal-approval'
import type { ApprovalConsent } from '../composables/use-session-approval'

import { ChatApprovalActions, ChatApprovalCheck } from '@proj-airi/stage-ui/components/scenarios/chat'
import { AnimatedHeight } from '@proj-airi/ui'
import { differenceInMinutes } from 'date-fns'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import ApprovalGrantModePicker from './approval-grant-mode-picker.vue'

const props = defineProps<{
  lane: TurboLane
  /** The mode that the picker shows. It moves at once when the owner chooses. */
  mode: ApprovalGrantMode
  /** The mode that Main granted, with its scope. The description follows it. */
  details: ApprovalGrantDetails
  /** The note of this lane that waits for the owner. */
  consent?: ApprovalConsent
  remember: boolean
  now: Date
}>()

const emit = defineEmits<{
  'select': [mode: ApprovalGrantMode]
  'agree': []
  'dismiss': []
  'update:remember': [remember: boolean]
  'toggleApp': [appName: string]
  'addApp': [appName: string]
  'editApps': []
}>()

const { t } = useI18n()
const terminal = computed(() => props.lane === 'terminal')
const customAppInput = ref('')

function formatAppList(appName?: string, allowedApps?: readonly string[]) {
  if (allowedApps && allowedApps.length > 0)
    return allowedApps.join(' · ')
  return appName ?? ''
}

function isAppSelected(appName: string) {
  const key = appName.trim().toLowerCase()
  return props.consent?.selectedApps.some(item => item.toLowerCase() === key) ?? false
}

function submitCustomApp() {
  const trimmed = customAppInput.value.trim()
  if (!trimmed)
    return
  emit('addApp', trimmed)
  customAppInput.value = ''
}

const confirmation = computed(() => {
  if (props.consent?.mode === 'full')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-full-confirm') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-full-confirm')
  return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-confirm') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-confirm')
})

/** When this lane asks the owner. It changes with the mode, so the owner knows what a mode does before an action. */
const description = computed(() => {
  const { mode, expiresAt, workspaceRoot, appName, allowedApps } = props.details
  const minutes = expiresAt === undefined ? 0 : Math.max(1, differenceInMinutes(expiresAt, props.now, { roundingMethod: 'ceil' }))
  if (mode === 'ask')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-ask-description') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-ask-description')
  if (mode === 'full')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-full-description') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-full-description')
  return terminal.value
    ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-description', { workspace: workspaceRoot ?? '', minutes })
    : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-description', { app: formatAppList(appName, allowedApps), minutes })
})

/** The facts of the note: what the mode allows, what it refuses, what leaves the device, and how long it lasts. */
const facts = computed(() => {
  const consent = props.consent
  if (!consent)
    return []
  const appLabel = props.lane === 'computer_use' && consent.mode === 'auto'
    ? formatAppList(consent.scope.appName, consent.selectedApps)
    : (consent.scope.appName ?? '')
  const scope = { workspace: consent.scope.workspaceRoot ?? '', app: appLabel }
  if (consent.mode === 'full') {
    return [
      { icon: props.lane === 'terminal' ? 'i-mingcute:terminal-box-line' : 'i-mingcute:cursor-line', text: terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-full-fact') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-full-fact') },
      { icon: 'i-mingcute:chat-3-line', text: t('tamagotchi.stage.chat-window.computer-tools.approval-full-session-fact') },
    ]
  }
  return [
    { icon: props.lane === 'terminal' ? 'i-mingcute:folder-open-line' : 'i-mingcute:computer-line', text: terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-fact', scope) : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-fact', scope) },
    { icon: 'i-mingcute:forbid-circle-line', text: terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-refused-fact') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-refused-fact') },
    { icon: 'i-mingcute:ai-line', text: t('tamagotchi.stage.chat-window.computer-tools.approval-auto-review-fact') },
    { icon: 'i-mingcute:time-line', text: t('tamagotchi.stage.chat-window.computer-tools.approval-auto-session-fact') },
  ]
})
</script>

<template>
  <div :class="['flex flex-col gap-1.5 px-2 py-1.5']">
    <p :class="['text-sm text-neutral-800 font-medium dark:text-neutral-100']">
      {{ terminal ? t('tamagotchi.stage.chat-window.computer-tools.approval-command') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use') }}
    </p>
    <ApprovalGrantModePicker
      :lane="lane"
      :model-value="mode"
      :pending="consent?.mode"
      @select="emit('select', $event)"
    />
    <!-- The note opens under the mode that asks for it. Its content stays in place, and the moving edge shows it. -->
    <AnimatedHeight>
      <!-- The new sentence takes its place at once, so the height moves to its end in one motion. The old one fades out
        over it. -->
      <div :class="['flex items-start justify-between gap-2']">
        <div :class="['relative min-w-0 flex-1']">
          <Transition
            enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            leave-active-class="absolute inset-x-0 top-0 transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            enter-from-class="opacity-0"
            leave-to-class="opacity-0"
          >
            <p :key="description" :class="['text-xs leading-relaxed text-neutral-500 dark:text-neutral-400']" :data-testid="`approval-${lane}-description`">
              {{ description }}
            </p>
          </Transition>
        </div>
        <button
          v-if="lane === 'computer_use' && details.mode === 'auto' && !consent"
          type="button"
          data-testid="approval-computer_use-edit-apps"
          :class="['shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-primary-600 transition-colors hover:bg-primary-500/10 dark:text-primary-400']"
          @click="emit('editApps')"
        >
          {{ t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-edit-apps') }}
        </button>
      </div>
      <section
        v-if="consent"
        :aria-label="confirmation"
        :data-testid="`approval-${lane}-consent`"
        :class="['mt-1.5 flex flex-col gap-2 rounded-lg p-2.5', 'bg-neutral-50 dark:bg-white/4']"
      >
        <p :class="['text-[13px] font-semibold', 'text-neutral-800 dark:text-neutral-50']">
          {{ confirmation }}
        </p>
        <p
          v-for="fact in facts"
          :key="fact.icon"
          :class="['flex items-start gap-2 text-xs leading-relaxed', 'text-neutral-600 dark:text-neutral-300']"
        >
          <span aria-hidden="true" :class="[fact.icon, 'mt-0.5 size-4 shrink-0 text-primary-500']" />
          <span>{{ fact.text }}</span>
        </p>
        <div
          v-if="lane === 'computer_use' && consent.mode === 'auto'"
          data-testid="approval-computer_use-apps-list"
          :class="['flex flex-col gap-1.5 rounded-md border border-neutral-200/80 bg-white/70 p-2 dark:border-white/10 dark:bg-black/20']"
        >
          <p :class="['text-[11px] font-medium text-neutral-600 dark:text-neutral-300']">
            {{ t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-apps') }}
          </p>
          <div :class="['max-h-32 flex flex-col gap-1 overflow-y-auto']">
            <ChatApprovalCheck
              v-for="(app, idx) in consent.availableApps"
              :key="app"
              :checked="isAppSelected(app)"
              :data-testid="`approval-computer_use-app-${idx}`"
              :data-app-name="app"
              :class="['self-start rounded-md py-0.5 text-xs', 'text-neutral-700 dark:text-neutral-200']"
              @toggle="emit('toggleApp', app)"
            >
              <span :class="['truncate']">{{ app }}</span>
            </ChatApprovalCheck>
          </div>
          <div :class="['flex items-center gap-1 pt-0.5']">
            <input
              v-model="customAppInput"
              type="text"
              data-testid="approval-computer_use-add-app-input"
              :placeholder="t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-add-app-placeholder')"
              :class="['min-w-0 flex-1 rounded border border-neutral-300/80 bg-white px-2 py-1 text-xs text-neutral-800 outline-none focus:border-primary-500 dark:border-white/15 dark:bg-neutral-900 dark:text-neutral-100']"
              @keydown.enter.prevent="submitCustomApp"
            >
            <button
              type="button"
              data-testid="approval-computer_use-add-app-btn"
              :class="['shrink-0 cursor-pointer rounded bg-primary-500/12 px-2 py-1 text-xs font-medium text-primary-700 transition-colors hover:bg-primary-500/20 dark:text-primary-300']"
              @click="submitCustomApp"
            >
              {{ t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-add-app') }}
            </button>
          </div>
        </div>
        <ChatApprovalCheck
          :checked="remember"
          :class="['self-start rounded-md py-0.5 text-xs', 'text-neutral-700 dark:text-neutral-200']"
          @toggle="emit('update:remember', !remember)"
        >
          {{ t('tamagotchi.stage.chat-window.computer-tools.approval-remember') }}
        </ChatApprovalCheck>
        <ChatApprovalActions
          :approve-label="consent.mode === 'full' ? t('tamagotchi.stage.chat-window.computer-tools.approval-full-allow') : t('tamagotchi.stage.chat-window.computer-tools.approval-auto-allow')"
          :reject-label="t('tamagotchi.stage.chat-window.computer-tools.cancel')"
          :test-id-prefix="`approval-${lane}`"
          @approve="emit('agree')"
          @reject="emit('dismiss')"
        />
      </section>
    </AnimatedHeight>
  </div>
</template>
