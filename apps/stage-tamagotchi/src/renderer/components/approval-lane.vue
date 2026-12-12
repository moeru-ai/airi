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
/** Translates a key of the chat menu. */
const tt = (name: string, params: Record<string, unknown> = {}) => t(`tamagotchi.stage.chat-window.computer-tools.${name}`, params)
const prefix = computed(() => props.lane === 'terminal' ? 'approval-command' : 'approval-computer-use')

/** When this lane asks the owner. It changes with the mode, so the owner knows what a mode does before an action. */
const description = computed(() => {
  const { mode, expiresAt, workspaceRoot, appName } = props.details
  const minutes = expiresAt === undefined ? 0 : Math.max(1, differenceInMinutes(expiresAt, props.now, { roundingMethod: 'ceil' }))
  return tt(`${prefix.value}-${mode}-description`, { workspace: workspaceRoot ?? '', app: appName ?? '', minutes })
})

/** The facts of the note: what the mode allows, what it refuses, what leaves the device, and how long it lasts. */
const facts = computed(() => {
  const consent = props.consent
  if (!consent)
    return []
  const scope = { workspace: consent.scope.workspaceRoot ?? '', app: consent.scope.appName ?? '' }
  if (consent.mode === 'full') {
    return [
      { icon: props.lane === 'terminal' ? 'i-mingcute:terminal-box-line' : 'i-mingcute:cursor-line', text: tt(`${prefix.value}-full-fact`) },
      { icon: 'i-mingcute:chat-3-line', text: tt('approval-full-session-fact') },
    ]
  }
  return [
    { icon: props.lane === 'terminal' ? 'i-mingcute:folder-open-line' : 'i-mingcute:computer-line', text: tt(`${prefix.value}-auto-fact`, scope) },
    { icon: 'i-mingcute:forbid-circle-line', text: tt(`${prefix.value}-auto-refused-fact`) },
    { icon: 'i-mingcute:ai-line', text: tt('approval-auto-review-fact') },
    { icon: 'i-mingcute:time-line', text: tt('approval-auto-session-fact') },
  ]
})
</script>

<template>
  <div :class="['flex flex-col gap-1.5 px-2 py-1.5']">
    <p :class="['text-sm text-neutral-800 font-medium dark:text-neutral-100']">
      {{ tt(prefix) }}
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
        :aria-label="tt(`${prefix}-${consent.mode}-confirm`)"
        :data-testid="`approval-${lane}-consent`"
        :class="['mt-1.5 flex flex-col gap-2 rounded-lg p-2.5', 'bg-neutral-50 dark:bg-white/4']"
      >
        <p :class="['text-[13px] font-semibold', 'text-neutral-800 dark:text-neutral-50']">
          {{ tt(`${prefix}-${consent.mode}-confirm`) }}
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
          {{ tt('approval-remember') }}
        </ChatApprovalCheck>
        <ChatApprovalActions
          :approve-label="tt(`approval-${consent.mode}-allow`)"
          :reject-label="tt('cancel')"
          :test-id-prefix="`approval-${lane}`"
          @approve="emit('agree')"
          @reject="emit('dismiss')"
        />
      </section>
    </AnimatedHeight>
  </div>
</template>
