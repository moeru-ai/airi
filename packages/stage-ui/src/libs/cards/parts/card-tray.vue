<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { cardTrayClasses } from '../classes'

/**
 * The bottom of a card that holds what the owner can do next: Suggestions and Input. It stays apart from the content
 * of the card, so its controls never read as content.
 */
const { t } = useI18n()
</script>

<template>
  <div :class="['flex flex-col gap-2', ...cardTrayClasses]">
    <span :class="['flex items-center gap-1 text-[11px] font-medium', 'text-primary-700 dark:text-primary-300']">
      <span aria-hidden="true" :class="['i-tabler:message-circle', 'text-xs']" />
      {{ t('stage.chat.card.next-steps') }}
    </span>
    <slot />
  </div>
</template>
