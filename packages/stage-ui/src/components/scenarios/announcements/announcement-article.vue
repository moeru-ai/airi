<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import { Button } from '@proj-airi/ui'
import { intlFormat, parseISO } from 'date-fns'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useActionLink } from '../../../composables/use-action-link'

/**
 * One announcement: date, title, body, optional cover, and optional action.
 *
 * `compact` fits the mobile drawer: date above a smaller title, and a narrow cover.
 * `reading` fits the desktop modal and window: a large title, a divider, and a wider cover.
 * Both variants place the action directly under the body text, including beside a portrait cover.
 */
const props = defineProps<{
  item: AnnouncementContent
  variant: 'compact' | 'reading'
  /** The cover failed to load, so the text takes the whole width. */
  coverFailed: boolean
}>()

const emit = defineEmits<{
  /** The user opened the action link. */
  actionClick: [item: AnnouncementContent]
  /** The action link changed the page in the same tab, so a host modal or drawer can close. */
  leave: []
  /** The cover image failed to load. */
  coverError: [coverUrl: string]
}>()

const { locale, t } = useI18n()
const { openActionLink } = useActionLink()

const hasCover = computed(() => Boolean(props.item.coverUrl) && !props.coverFailed)
const sideCover = computed(() => props.item.layout === 'portrait' && hasCover.value)
const hasAction = computed(() => Boolean(props.item.actionUrl && props.item.actionLabel))
const date = computed(() => intlFormat(parseISO(props.item.startsAt), { year: 'numeric', month: '2-digit', day: '2-digit' }, { locale: locale.value }))

// The action is an HTTPS link. An app link, such as a settings page, opens inside AIRI. Other links open in the browser.
function openAction() {
  const inApp = openActionLink(props.item.actionUrl)
  emit('actionClick', props.item)
  if (inApp)
    emit('leave')
}
</script>

<template>
  <article :aria-label="item.title" :class="['min-w-0 flex flex-1 flex-col break-words']">
    <template v-if="variant === 'reading'">
      <h2 :class="['text-xl font-semibold leading-snug tracking-tight text-neutral-900 dark:text-neutral-50']">
        {{ item.title }}
      </h2>
      <div :class="['mt-2 flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
        <span aria-hidden="true" :class="['i-mingcute:calendar-line size-3.5 text-primary-500 dark:text-primary-400']" />
        <time :datetime="item.startsAt">{{ date }}</time>
      </div>
      <div :class="['my-4 h-px bg-neutral-900/6 dark:bg-white/8']" />
    </template>

    <div :class="[sideCover ? 'flex items-start' : 'flex flex-col', variant === 'reading' ? 'gap-6' : 'gap-3']">
      <img
        v-if="hasCover && !sideCover"
        :key="item.coverUrl"
        :src="item.coverUrl"
        :alt="t('stage.announcements.cover')"
        referrerpolicy="no-referrer"
        :class="[
          'h-auto w-full rounded-2xl object-cover',
          variant === 'reading' ? 'max-h-56' : 'max-h-48',
        ]"
        @error="emit('coverError', item.coverUrl)"
      >

      <div :class="['min-w-0 flex flex-1 flex-col gap-1.5']">
        <template v-if="variant === 'compact'">
          <div :class="['flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
            <span aria-hidden="true" :class="['i-mingcute:calendar-line size-3.5 text-primary-500 dark:text-primary-400']" />
            <time :datetime="item.startsAt">{{ date }}</time>
          </div>
          <h2 :class="['text-lg font-semibold leading-snug text-neutral-900 dark:text-neutral-50']">
            {{ item.title }}
          </h2>
        </template>
        <p
          :class="[
            'whitespace-pre-wrap text-sm',
            variant === 'reading' ? 'leading-7 text-neutral-700 dark:text-neutral-300' : 'leading-relaxed text-neutral-600 dark:text-neutral-300',
          ]"
        >
          {{ item.body }}
        </p>
        <div v-if="hasAction" :class="[variant === 'reading' ? 'pt-4.5' : 'pt-2.5']">
          <Button
            shape="rounded"
            color="primary"
            variant="secondary"
            size="sm"
            icon="i-mingcute:arrow-right-up-line"
            icon-position="end"
            :label="item.actionLabel"
            data-testid="announcement-action"
            @click="openAction"
          />
        </div>
      </div>

      <img
        v-if="sideCover"
        :key="item.coverUrl"
        :src="item.coverUrl"
        :alt="t('stage.announcements.cover')"
        referrerpolicy="no-referrer"
        :class="[
          'h-auto shrink-0 rounded-2xl object-cover',
          variant === 'reading' ? 'max-h-72 w-40' : 'max-h-44 w-26',
        ]"
        @error="emit('coverError', item.coverUrl)"
      >
    </div>
  </article>
</template>
