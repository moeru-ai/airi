<script setup lang="ts">
import { ResponsiveDialog } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const showDialog = defineModel({ type: Boolean, default: false, required: false })
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    :title="t('stage.mobile-tools.about')"
    size="2xl"
    content-class="md:overflow-y-auto scrollbar-none"
  >
    <template v-if="$slots.trigger" #trigger>
      <slot name="trigger" />
    </template>
    <slot />
  </ResponsiveDialog>
</template>
