<script setup lang="ts">
import { useI18n } from 'vue-i18n'

/**
 * The bottom of a card that holds what the owner can do next: Suggestions and Input. It stays apart from the content
 * of the card, so its controls never read as content.
 */
const { t } = useI18n()
</script>

<template>
  <!-- The card is 16px round and the tray has 10px padding, so the controls in it are 6px round. -->
  <div :class="['flex flex-col gap-2 px-2.5 pb-2.5 pt-2', 'bg-primary-50/80 dark:bg-primary-950/45']">
    <span :class="['flex items-center gap-1 text-[11px] font-medium', 'text-primary-700 dark:text-primary-300']">
      <span aria-hidden="true" :class="['i-tabler:message-circle', 'text-xs']" />
      {{ t('stage.chat.card.next-steps') }}
    </span>
    <slot />
  </div>
</template>
