<script setup lang="ts">
import type { ChatHistoryItem, ErrorMessage } from '../../../../types/chat'

import { isCustomProvidersDisabled, isFluxPurchaseDisabled, isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { BasicButton, IconButton } from '@proj-airi/ui'
import { computed, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import { AIRI_FLUX_URL } from '../../../../constants/public-links'
import { chatErrorKindOf } from '../../../../libs/chat-error'
import { useAuthStore } from '../../../../stores/auth'
import { MarkdownRenderer } from '../../../markdown'
import { getChatHistoryItemCopyText } from '../utils'
import { ChatActionMenu } from './action-menu'

const props = withDefaults(defineProps<{
  message: ErrorMessage
  label: string
  retryLabel?: string
  retryState?: 'available' | 'busy' | 'desktop-action'
  canDelete?: boolean
  showPlaceholder?: boolean
  variant?: 'desktop' | 'mobile'
  /** How the bubble paints its background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
}>(), {
  canDelete: true,
  showPlaceholder: false,
  variant: 'desktop',
  surface: 'translucent',
})

const emit = defineEmits<{
  (e: 'copy'): void
  (e: 'retry'): void
  (e: 'delete'): void
}>()
const { t } = useI18n()

const errorTitles = {
  'setup': () => t('stage.chat.error-kinds.setup.title'),
  'agent-loop': () => t('stage.chat.error-kinds.agent-loop.title'),
  'too-large': () => t('stage.chat.error-kinds.too-large.title'),
  'auth': () => t('stage.chat.error-kinds.auth.title'),
  'no-credit': () => t('stage.chat.error-kinds.no-credit.title'),
  'rate-limit': () => t('stage.chat.error-kinds.rate-limit.title'),
  'not-found': () => t('stage.chat.error-kinds.not-found.title'),
  'bad-request': () => t('stage.chat.error-kinds.bad-request.title'),
  'server': () => t('stage.chat.error-kinds.server.title'),
  'timeout': () => t('stage.chat.error-kinds.timeout.title'),
  'network': () => t('stage.chat.error-kinds.network.title'),
}

const errorHints = {
  'setup': () => t('stage.chat.error-kinds.setup.hint'),
  'agent-loop': () => t('stage.chat.error-kinds.agent-loop.hint'),
  'too-large': () => t('stage.chat.error-kinds.too-large.hint'),
  'auth': () => t('stage.chat.error-kinds.auth.hint'),
  'no-credit': () => t('stage.chat.error-kinds.no-credit.hint'),
  'rate-limit': () => t('stage.chat.error-kinds.rate-limit.hint'),
  'not-found': () => t('stage.chat.error-kinds.not-found.hint'),
  'bad-request': () => t('stage.chat.error-kinds.bad-request.hint'),
  'server': () => t('stage.chat.error-kinds.server.hint'),
  'timeout': () => t('stage.chat.error-kinds.timeout.hint'),
  'network': () => t('stage.chat.error-kinds.network.hint'),
}
const detailsOpen = shallowRef(false)
const authStore = useAuthStore()

const summary = computed(() => {
  const firstLine = props.message.content.trim().split(/\r?\n/u, 1)[0]
  const payloadStart = firstLine.indexOf(': {')
  const text = payloadStart >= 0 ? firstLine.slice(0, payloadStart) : firstLine
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
})
// A tagged failure shows a title and a hint in plain words. Its raw text moves behind the details toggle.
// The tag comes from where the failure was thrown, so the card never reads the error text.
const failure = computed(() => props.message.failure)
const known = computed(() => failure.value ? chatErrorKindOf(failure.value) : undefined)
const official = computed(() => failure.value?.origin === 'upstream' && failure.value.official === true)
const canRetry = computed(() => props.retryState === 'available' && !props.showPlaceholder)
const hint = computed(() => {
  if (props.retryState === 'desktop-action')
    return t('stage.chat.actions.retry-desktop-action')
  if (props.retryState === 'busy')
    return t('stage.chat.actions.retry-busy')
  if (!known.value)
    return ''
  if (isCustomProvidersDisabled()) {
    if (known.value === 'auth')
      return t('stage.chat.error-kinds.auth.hint-signed-out')
    if (known.value === 'no-credit' || known.value === 'setup' || known.value === 'not-found')
      return ''
  }
  // The AIRI service refuses an expired sign-in. A service with the owner's own key refuses the key.
  if (known.value === 'auth' && official.value)
    return t('stage.chat.error-kinds.auth.hint-signed-out')
  if (known.value === 'no-credit' && !official.value)
    return t('stage.chat.error-kinds.no-credit.hint-provider')
  return errorHints[known.value]()
})

/**
 * A failure that the owner can fix on another page gets a button to it.
 * - No Flux left on the AIRI service: the Subscription page.
 * - Refused sign-in on the AIRI service: sign in. Refused key of another service: the provider settings.
 * - A chat that is not set up: the provider settings.
 */
const action = computed<{ label: string, to: string } | { label: string, run: () => void } | undefined>(() => {
  if (!isFluxPurchaseDisabled() && known.value === 'no-credit' && official.value)
    return { label: t('stage.chat.error-kinds.no-credit.action'), to: AIRI_FLUX_URL }
  if (known.value === 'auth' && official.value)
    return { label: t('stage.chat.error-kinds.auth.action-sign-in'), run: () => void authStore.requestLogin() }
  if (!isCustomProvidersDisabled() && (known.value === 'auth' || known.value === 'setup'))
    return { label: t('stage.chat.error-kinds.auth.action-providers'), to: '/settings/providers' }
  return undefined
})
const actionClasses = [
  'mt-2.5 inline-flex min-h-8 items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium no-underline',
  'bg-white/80 text-violet-700 hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500',
  'dark:bg-violet-900/60 dark:text-violet-100 dark:hover:bg-violet-900',
  'transition-colors duration-200',
]
const hasDetails = computed(() => Boolean(known.value) || props.message.content.length > 240 || props.message.content.split(/\r?\n/u).length > 4)

const boxClasses = computed(() => {
  if (props.surface === 'opaque')
    return ['bg-violet-100 shadow-md dark:bg-violet-950']

  return [
    props.variant === 'mobile'
      ? 'bg-violet-100/60 backdrop-blur-xl dark:bg-violet-950/60'
      : 'bg-violet-100/80 dark:bg-violet-950/80',
  ]
})
const copyText = computed(() => getChatHistoryItemCopyText(props.message as ChatHistoryItem))
</script>

<template>
  <div
    :class="[
      // The width of the history, not of the window, limits the card. A narrow chat column is much narrower than the window.
      'w-fit max-w-[min(28rem,calc(100%-3rem))] min-w-0 flex items-end gap-1',
      'mr-12',
      'font-cute',
    ]"
  >
    <ChatActionMenu
      :copy-text="copyText"
      :can-delete="canDelete && !showPlaceholder"
      :can-retry="canRetry"
      @copy="emit('copy')"
      @retry="emit('retry')"
      @delete="emit('delete')"
    >
      <template #default>
        <div
          :class="[
            'chat-message-item-container',
            boxClasses,
            'relative max-w-full overflow-hidden',
            // A short title alone made a thin card, so the card keeps a minimum width.
            'min-w-64 flex flex-col rounded-xl',
            'h-unset <sm:h-fit',
            'shadow-sm shadow-violet-200/50 dark:shadow-none',
            (isStageWeb() || isStageCapacitor()) && props.variant === 'mobile' ? 'select-none sm:select-auto' : '',
          ]"
        >
          <div :class="[variant === 'mobile' ? 'px-2 py-2' : 'px-3 py-3']">
            <div :class="['flex items-start justify-between gap-3']">
              <span :class="['min-w-0 text-xs text-neutral-500 font-medium dark:text-neutral-400']">{{ label }}</span>
              <span aria-hidden="true" :class="['i-solar:danger-triangle-bold-duotone size-4 shrink-0 text-violet-500']" />
            </div>
            <div v-if="showPlaceholder" :class="['i-eos-icons:three-dots-loading']" />
            <template v-else-if="known">
              <p :class="['mt-1 mb-0 break-anywhere text-sm text-neutral-800 font-medium leading-relaxed dark:text-neutral-100']">
                {{ errorTitles[known]() }}
              </p>
            </template>
            <MarkdownRenderer
              v-else-if="!hasDetails && !isCustomProvidersDisabled()"
              :content="message.content"
              :class="['break-anywhere', 'text-sm text-neutral-800 font-medium dark:text-neutral-100']"
            />
            <template v-else>
              <p :class="['mt-1 mb-0 break-anywhere text-sm text-neutral-800 font-medium leading-relaxed dark:text-neutral-100']">
                {{ hasDetails ? summary : message.content }}
              </p>
            </template>
            <p v-if="!showPlaceholder && hint" :class="['mt-1 mb-0 break-anywhere text-xs text-neutral-500 leading-relaxed dark:text-neutral-400']">
              {{ hint }}
            </p>
            <RouterLink v-if="!showPlaceholder && action && 'to' in action" :to="action.to" :class="actionClasses">
              {{ action.label }}
              <span aria-hidden="true" :class="['i-solar:arrow-right-linear size-3.5 shrink-0']" />
            </RouterLink>
            <BasicButton v-else-if="!showPlaceholder && action && 'run' in action" size="unset" :class="actionClasses" @click.stop="action.run()">
              {{ action.label }}
              <span aria-hidden="true" :class="['i-solar:arrow-right-linear size-3.5 shrink-0']" />
            </BasicButton>
            <!-- The raw text matters only when someone looks into a failure, so its entry is a quiet link in the corner. -->
            <div
              v-if="hasDetails && detailsOpen && !showPlaceholder"
              :class="['mt-2.5 rounded-lg px-2.5 py-2', 'bg-white/60 dark:bg-neutral-900/40']"
            >
              <pre
                :class="[
                  'm-0 max-h-48 max-w-full overflow-auto',
                  'whitespace-pre-wrap break-all font-mono text-xs',
                  'text-neutral-700 dark:text-neutral-200',
                ]"
              >{{ message.content }}</pre>
            </div>
            <div v-if="hasDetails && !showPlaceholder" :class="['mt-1.5 flex justify-end']">
              <BasicButton
                size="unset"
                :aria-expanded="detailsOpen"
                :class="[
                  '-mx-1.5 -my-1 rounded-md px-1.5 py-1 text-xs',
                  'text-neutral-400 hover:text-violet-600 dark:text-neutral-500 dark:hover:text-violet-300',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500',
                  'transition-colors duration-200',
                ]"
                @click.stop="detailsOpen = !detailsOpen"
              >
                {{ detailsOpen ? t('stage.chat.error-details.hide') : t('stage.chat.error-details.show') }}
                <!-- The details open in place, so the arrow points down, and up once they are open. -->
                <span
                  aria-hidden="true"
                  :class="[detailsOpen ? 'i-solar:alt-arrow-up-linear' : 'i-solar:alt-arrow-down-linear', 'size-3 shrink-0']"
                />
              </BasicButton>
            </div>
          </div>
        </div>
      </template>
    </ChatActionMenu>
    <div
      v-if="canRetry"
      :class="['shrink-0']"
    >
      <IconButton
        icon="i-solar:refresh-bold"
        :aria-label="retryLabel"
        @click="emit('retry')"
      />
    </div>
  </div>
</template>
