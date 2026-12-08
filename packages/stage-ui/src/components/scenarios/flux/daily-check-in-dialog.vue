<script setup lang="ts">
import { IconButton, ResponsiveDialog } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import DailyCheckInSection from './daily-check-in-section.vue'

const props = withDefaults(defineProps<{
  /** Surface mode: centered dialog on desktop, bottom drawer on mobile, or responsive. @default 'responsive' */
  presentation?: 'responsive' | 'dialog' | 'drawer'
  /** Shows a back arrow in the drawer header to return to the parent mobile menu. @default false */
  showBack?: boolean
}>(), {
  presentation: 'responsive',
  showBack: false,
})

const emit = defineEmits<{
  back: []
  afterClose: []
}>()

const open = defineModel<boolean>('open', { default: false })
const { t } = useI18n()
</script>

<template>
  <ResponsiveDialog
    v-model="open"
    :presentation="props.presentation"
    :title="t('settings.pages.flux.checkIn.title')"
    size="unset"
    surface="airy"
    :padding="false"
    content-test-id="daily-checkin-dialog"
    :content-class="['w-[min(23.5rem,calc(100vw-2rem))] max-h-[85vh] flex flex-col overflow-hidden']"
    @after-close="emit('afterClose')"
  >
    <header
      :class="[
        'flex shrink-0 items-center justify-between gap-3 px-4 pt-3.5 pb-2',
      ]"
    >
      <div :class="['flex min-w-0 items-center gap-2']">
        <IconButton
          v-if="props.showBack"
          data-testid="daily-checkin-back"
          :aria-label="t('stage.mobile-tools.menu')"
          :title="t('stage.mobile-tools.menu')"
          :class="[
            '-ml-1 size-8 rounded-full text-neutral-500',
            'hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
          @click="emit('back')"
        >
          <span aria-hidden="true" :class="['i-solar:alt-arrow-left-linear size-5']" />
        </IconButton>
        <span
          v-else
          aria-hidden="true"
          :class="['i-solar:bolt-bold-duotone ml-1 size-5 shrink-0', 'text-primary-500 dark:text-primary-400']"
        />
        <span :class="['truncate font-sans-rounded text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-50']">
          {{ t('settings.pages.flux.checkIn.title') }}
        </span>
      </div>

      <IconButton
        v-if="props.presentation !== 'drawer'"
        data-testid="daily-checkin-dialog-close"
        :aria-label="t('stage.chat.daily-check-in.dismiss')"
        :title="t('stage.chat.daily-check-in.dismiss')"
        :class="[
          'size-7 rounded-full text-neutral-500',
          'hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
        @click="open = false"
      >
        <span aria-hidden="true" :class="['i-solar:close-circle-outline size-4.5']" />
      </IconButton>
    </header>

    <div :class="['min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-1']">
      <DailyCheckInSection :active="open" surface="dialog" />
    </div>
  </ResponsiveDialog>
</template>
