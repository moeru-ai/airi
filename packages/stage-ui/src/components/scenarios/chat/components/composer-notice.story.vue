<script setup lang="ts">
import ChatComposerNotice from './composer-notice.vue'
</script>

<template>
  <Story
    title="Chat Composer Notice"
    group="chat"
    :layout="{ type: 'grid', width: 420 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="primary"
      title="Primary (Reward)"
    >
      <ChatComposerNotice
        tone="primary"
        icon="i-solar:bolt-bold-duotone"
        message="Daily check-in · +5 Flux"
        action-label="Don't show again"
        dismiss-label="Dismiss"
      />
    </Variant>

    <Variant
      id="neutral"
      title="Neutral"
    >
      <ChatComposerNotice
        tone="neutral"
        icon="i-solar:info-circle-outline"
        message="New cloud announcements are available."
        action-label="View"
        dismiss-label="Dismiss"
      />
    </Variant>

    <Variant
      id="warning"
      title="Warning"
    >
      <ChatComposerNotice
        tone="warning"
        icon="i-solar:bolt-bold-duotone"
        message="Low Flux balance remaining."
        action-label="Top up"
        dismiss-label="Dismiss"
      />
    </Variant>
  </Story>
</template>
