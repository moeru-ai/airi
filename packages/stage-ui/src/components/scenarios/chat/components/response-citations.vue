<script setup lang="ts">
import type { Citation } from '@proj-airi/core-agent'

import { TransitionVertical } from '@proj-airi/ui'
import { computed, ref, shallowRef, useId } from 'vue'
import { useI18n } from 'vue-i18n'

import { citationSources } from '../../../markdown/citations'

/**
 * The sources of a reply, under its text. The text shows each cited page as a pill where it cites it, so this row stays
 * small: the icons of the first sites and a count. It opens to a list of every source.
 */
const props = defineProps<{ citations: Citation[] }>()

const { t } = useI18n()
const sources = computed(() => citationSources(props.citations))
const stacked = computed(() => sources.value.slice(0, 4))
const open = shallowRef(false)
const listId = useId()

// A site without an icon, or with an icon that does not load, shows the first letter of its name.
const brokenIcons = ref(new Set<string>())

function markBroken(key: string) {
  brokenIcons.value = new Set(brokenIcons.value).add(key)
}
</script>

<template>
  <div v-if="sources.length" :class="['flex flex-col gap-1']">
    <button
      type="button"
      :aria-expanded="open"
      :aria-controls="listId"
      :class="[
        'w-fit flex items-center gap-1.5 rounded-full p-0.5 pr-2 outline-none',
        'text-xs text-neutral-500 dark:text-neutral-400',
        'transition-colors duration-150 motion-reduce:transition-none',
        'hover:bg-neutral-500/10 focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="open = !open"
    >
      <span :class="['flex items-center']" aria-hidden="true">
        <span
          v-for="source in stacked"
          :key="source.key"
          :class="[
            'relative size-5 inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full [&+&]:-ml-1',
            // A thin dark edge parts the white discs where they overlap, on any fill behind the row.
            'bg-white text-[10px] font-semibold text-neutral-600 ring-1 ring-black/10',
          ]"
        >
          {{ source.initial }}
          <img
            v-if="!brokenIcons.has(source.key)"
            :src="source.favicon"
            alt=""
            loading="lazy"
            referrerpolicy="no-referrer"
            :class="['absolute inset-[3px] size-[calc(100%-6px)] bg-white object-contain']"
            @error="markBroken(source.key)"
          >
        </span>
      </span>
      <span>{{ t('stage.chat.response-citations.sources', { count: sources.length }, sources.length) }}</span>
      <span
        :class="['i-solar:alt-arrow-down-linear size-3.5 transition-transform duration-200 motion-reduce:transition-none', open ? 'rotate-180' : '']"
        aria-hidden="true"
      />
    </button>
    <TransitionVertical>
      <ul v-if="open" :id="listId" :class="['flex flex-col']">
        <li v-for="source in sources" :key="source.key">
          <a
            :href="source.url"
            target="_blank"
            rel="noopener noreferrer"
            :class="[
              'flex items-center gap-2 rounded-lg px-1.5 py-1 outline-none',
              'transition-colors duration-150 motion-reduce:transition-none',
              'hover:bg-neutral-500/10 focus-visible:ring-2 focus-visible:ring-primary-400/60',
            ]"
          >
            <span
              :class="[
                'relative size-4 inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full',
                'bg-white text-[9px] font-semibold text-neutral-600',
              ]"
              aria-hidden="true"
            >
              {{ source.initial }}
              <img
                v-if="!brokenIcons.has(source.key)"
                :src="source.favicon"
                alt=""
                loading="lazy"
                referrerpolicy="no-referrer"
                :class="['absolute inset-0.5 size-[calc(100%-4px)] bg-white object-contain']"
                @error="markBroken(source.key)"
              >
            </span>
            <span :class="['min-w-0 truncate text-xs', 'text-neutral-700 dark:text-neutral-200']">{{ source.title }}</span>
            <span :class="['shrink-0 text-[11px]', 'text-neutral-400 dark:text-neutral-500']">{{ source.site }}</span>
          </a>
        </li>
      </ul>
    </TransitionVertical>
  </div>
</template>
