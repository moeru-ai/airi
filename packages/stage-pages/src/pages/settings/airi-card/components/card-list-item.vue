<script setup lang="ts">
import type { CardMarketSource } from '@proj-airi/stage-ui/libs/market-cards'
import type { CardSyncState } from '@proj-airi/stage-ui/stores/modules/airi-card'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import CardModelPreview from './card-model-preview.vue'

const props = defineProps<{
  id: string
  name: string
  isActive: boolean
  version: string
  /** Where the character came from on the market, read from the card. Absent for a character that did not come from the market. */
  marketSource?: CardMarketSource
  modelId?: string
  /** Absent when the user is not signed in, because nothing is uploaded then. */
  syncState?: CardSyncState
}>()

const { t } = useI18n()

/** A quiet state shows nothing. Only a card that the account refused, and that stays on this device, gets a mark. */
const refused = computed(() => props.syncState === 'refused')
</script>

<template>
  <RouterLink
    :to="`/settings/airi-card/${encodeURIComponent(id)}`"
    :aria-label="marketSource ? `${t('settings.pages.card.view-card')}: ${name} · ${t('settings.pages.card.market.source')}` : `${t('settings.pages.card.view-card')}: ${name}`"
    :class="[
      'group grid min-w-0 content-start gap-2.5 text-left text-inherit no-underline',
      'rounded-2xl outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary-400',
    ]"
  >
    <CardModelPreview
      :model-id="modelId"
      :class="[
        'aspect-[3/4] rounded-2xl',
        'transition-[transform,box-shadow] duration-350 ease-out',
        'group-hover:-translate-y-1 group-hover:shadow-[0_14px_28px_-12px_rgb(0_0_0/0.55)]',
        'motion-reduce:transition-none motion-reduce:group-hover:translate-y-0',
      ]"
    >
      <span
        v-if="isActive"
        :class="[
          'absolute left-2.5 top-2.5 flex items-center gap-1 rounded-full px-2 py-0.5',
          'bg-primary-500 text-xs text-white font-medium',
        ]"
      >
        <span class="i-solar:check-circle-bold-duotone" aria-hidden="true" />
        {{ t('settings.pages.card.active_badge') }}
      </span>
    </CardModelPreview>

    <div :class="['min-w-0 px-0.5']">
      <h2 :class="['truncate font-cute text-lg font-extrabold leading-tight']">
        {{ name }}
      </h2>
      <div :class="['mt-1 flex items-center justify-between gap-2']">
        <!-- A long version gets clipped first, so the market label that tells a market card from the bundled one stays. -->
        <span :class="['min-w-0 flex gap-1 text-xs text-neutral-500 dark:text-neutral-400']">
          <span class="truncate tabular-nums">v{{ version }}</span>
          <span v-if="marketSource" :class="['shrink-0 whitespace-nowrap']" data-market-source :data-market-item="marketSource.itemId">
            · {{ t('settings.pages.card.market.source') }}
          </span>
        </span>
        <span
          v-if="refused"
          :class="['flex items-center text-sm text-amber-500']"
          :title="t('settings.pages.card.sync.state.refused')"
          :aria-label="t('settings.pages.card.sync.state.refused')"
          data-sync-state="refused"
        >
          <span :class="['i-solar:cloud-cross-outline']" aria-hidden="true" />
        </span>
      </div>
    </div>
  </RouterLink>
</template>
