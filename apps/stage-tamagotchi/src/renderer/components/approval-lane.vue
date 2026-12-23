<script setup lang="ts">
import type { ApprovalGrantDetails, ApprovalGrantMode, TurboLane } from '../../shared/eventa/terminal-approval'
import type { ApprovalConsent } from '../composables/use-session-approval'

import { ChatApprovalActions, ChatApprovalCheck } from '@proj-airi/stage-ui/components/scenarios/chat'
import { AnimatedHeight } from '@proj-airi/ui'
import { differenceInMinutes } from 'date-fns'
import { computed } from 'vue'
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
}>()

const { t } = useI18n()
const terminal = computed(() => props.lane === 'terminal')
const confirmation = computed(() => {
  if (props.consent?.mode === 'full')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-full-confirm') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-full-confirm')
  return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-confirm') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-confirm')
})

/** When this lane asks the owner. It changes with the mode, so the owner knows what a mode does before an action. */
const description = computed(() => {
  const { mode, expiresAt, workspaceRoot, appName } = props.details
  const minutes = expiresAt === undefined ? 0 : Math.max(1, differenceInMinutes(expiresAt, props.now, { roundingMethod: 'ceil' }))
  if (mode === 'ask')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-ask-description') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-ask-description')
  if (mode === 'full')
    return terminal.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-full-description') : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-full-description')
  return terminal.value
    ? t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-description', { workspace: workspaceRoot ?? '', minutes })
    : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-description', { app: appName ?? '', minutes })
})

/** The facts of the note: what the mode allows, what it refuses, what leaves the device, and how long it lasts. */
const facts = computed(() => {
  const consent = props.consent
  if (!consent)
    return []
  const scope = { workspace: consent.scope.workspaceRoot ?? '', app: consent.scope.appName ?? '' }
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
      <div :class="['relative']">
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
