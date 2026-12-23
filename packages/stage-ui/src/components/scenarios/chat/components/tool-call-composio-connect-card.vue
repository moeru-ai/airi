<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { Alert, Button, GhostButton } from '@proj-airi/ui'
import { useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, inject, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { bubbleCardContextKey } from '../../../../libs/bubble-cards'
import { cardHeadClasses, cardIconSquareClasses, cardSurfaceClasses, cardTitleClasses, cardTrayClasses, cardWatermarkClasses } from '../../../../libs/cards/classes'
import { canonicalComposioSlug, composioBrandColorIconOf, composioBrandIconOf } from '../../../../libs/composio-catalog'
import { useAuthStore } from '../../../../stores/auth'
import { useComposioStore } from '../../../../stores/modules/composio'
import { useReplyActions } from '../composables/use-reply-actions'

const props = defineProps<{
  toolkit: string
  name: string
  reason: string
  followUpPrompt?: string | null
  initialConnected?: boolean
  messageId?: string
}>()

const { t } = useI18n()
const authStore = useAuthStore()
const composioStore = useComposioStore()
const { toolkits, busyToolkits } = storeToRefs(composioStore)
const bubbleCard = inject(bubbleCardContextKey, null)
const fallbackReplyActions = useReplyActions(() => props.messageId ?? bubbleCard?.place.value.messageId)
const replyLocked = computed(() => bubbleCard ? bubbleCard.locked.value : fallbackReplyActions.locked.value)
const sendReply = (text: string) => bubbleCard ? bubbleCard.send(text) : fallbackReplyActions.send(text)

const dismissed = ref(false)
const awaitingOAuthReturn = ref(false)
const localError = ref<string | null>(null)
const continuing = ref(false)

const canonicalSlug = computed(() => canonicalComposioSlug(props.toolkit))
/** Monochrome brand mark used as the solid-color header watermark and fallback icon. */
const monoBrandIcon = computed(() => composioBrandIconOf(canonicalSlug.value) ?? 'i-solar:plug-circle-bold-duotone')
/** Full-color brand mark used for the foreground icon badge when available. */
const colorBrandIcon = computed(() => composioBrandColorIconOf(canonicalSlug.value))
const liveToolkit = computed(() => toolkits.value.find(item => canonicalComposioSlug(item.slug) === canonicalSlug.value))
const isConnected = computed(() => liveToolkit.value?.isConnected ?? Boolean(props.initialConnected))
const isBusy = computed(() => Boolean(busyToolkits.value[canonicalSlug.value] || busyToolkits.value[props.toolkit]))

async function handleConnect() {
  localError.value = null
  try {
    const result = await composioStore.connectToolkit(liveToolkit.value?.slug ?? props.toolkit)
    if (result.redirectUrl && typeof window !== 'undefined') {
      window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
      awaitingOAuthReturn.value = true
    }
    else {
      await composioStore.refreshToolkits()
    }
  }
  catch (err) {
    localError.value = errorMessageFrom(err) ?? t('stage.chat.composio-connect.failed')
  }
}

async function handleContinue() {
  if (!props.followUpPrompt || continuing.value || replyLocked.value)
    return
  continuing.value = true
  try {
    await sendReply(props.followUpPrompt)
  }
  finally {
    continuing.value = false
  }
}

function refreshOnOAuthReturn() {
  if (!awaitingOAuthReturn.value || !authStore.isAuthenticated)
    return
  awaitingOAuthReturn.value = false
  void composioStore.refreshToolkits()
}

if (typeof window !== 'undefined') {
  useEventListener(window, 'focus', refreshOnOAuthReturn)
  useEventListener(document, 'visibilitychange', () => {
    if (document.visibilityState === 'visible')
      refreshOnOAuthReturn()
  })
}
</script>

<template>
  <section
    :aria-label="t('stage.chat.composio-connect.title', { name: props.name })"
    :class="cardSurfaceClasses"
  >
    <div :class="cardHeadClasses">
      <span :class="[monoBrandIcon, cardWatermarkClasses]" aria-hidden="true" />
      <div :class="['relative flex items-center gap-2']">
        <span
          v-if="colorBrandIcon"
          :class="['size-7 shrink-0 grid place-items-center rounded-md bg-white/95 shadow-xs dark:bg-neutral-800/95']"
        >
          <span
            :class="[colorBrandIcon.icon, 'size-4.5', colorBrandIcon.invertInDark ? 'dark:invert' : '']"
            aria-hidden="true"
          />
        </span>
        <span v-else :class="cardIconSquareClasses">
          <span :class="[monoBrandIcon, 'size-4']" aria-hidden="true" />
        </span>
        <span :class="['min-w-0 flex flex-col']">
          <span :class="cardTitleClasses">
            {{ isConnected
              ? t('stage.chat.composio-connect.connected-title', { name: props.name })
              : props.name }}
          </span>
          <span :class="['truncate text-[11px] text-neutral-500 dark:text-neutral-400']">
            {{ t('stage.chat.composio-connect.subtitle') }}
          </span>
        </span>
      </div>
    </div>

    <div :class="['flex flex-col gap-2 px-3 py-2.5']">
      <p
        v-if="props.reason"
        :class="['m-0 text-xs leading-relaxed text-neutral-700 dark:text-neutral-200']"
      >
        {{ props.reason }}
      </p>

      <Alert
        v-if="awaitingOAuthReturn && !isConnected"
        tone="info"
        :title="t('stage.chat.composio-connect.waiting')"
      />

      <Alert
        v-if="localError"
        tone="danger"
        :title="localError"
      />
    </div>

    <div :class="cardTrayClasses">
      <div v-if="isConnected" :class="['flex flex-wrap items-center justify-between gap-2']">
        <span :class="['inline-flex items-center gap-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-200']">
          <span :class="['i-solar:check-circle-bold size-3.5 text-emerald-600 dark:text-emerald-400']" aria-hidden="true" />
          <span>{{ t('stage.chat.composio-connect.connected-status', { name: props.name }) }}</span>
        </span>
        <Button
          v-if="props.followUpPrompt && !replyLocked"
          color="primary"
          variant="primary"
          size="sm"
          icon="i-solar:arrow-right-linear"
          icon-position="end"
          :class="['!rounded-md']"
          :loading="continuing"
          :label="t('stage.chat.composio-connect.continue')"
          @click="handleContinue"
        />
      </div>

      <div v-else-if="dismissed" :class="['flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400']">
        <span>{{ t('stage.chat.composio-connect.dismissed') }}</span>
      </div>

      <div v-else :class="['flex flex-wrap items-center gap-1.5']">
        <Button
          color="primary"
          variant="primary"
          size="sm"
          icon="i-solar:arrow-right-up-linear"
          icon-position="end"
          :class="['!rounded-md']"
          :loading="isBusy"
          :label="t('stage.chat.composio-connect.connect', { name: props.name })"
          @click="handleConnect"
        />
        <GhostButton
          size="sm"
          :class="['!rounded-md']"
          @click="dismissed = true"
        >
          {{ t('stage.chat.composio-connect.dismiss') }}
        </GhostButton>
      </div>
    </div>
  </section>
</template>
