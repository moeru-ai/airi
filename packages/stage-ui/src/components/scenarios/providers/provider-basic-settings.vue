<script setup lang="ts">
import { GhostButton } from '@proj-airi/ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  title?: string
  description?: string
  onReset?: () => void
}>()

const { t } = useI18n()

// A reset clears the API key. The first press arms the button as the confirmation, and a second press resets.
const resetArmed = ref(false)

function reset() {
  if (resetArmed.value)
    props.onReset?.()
  resetArmed.value = !resetArmed.value
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <div
      :class="[
        'flex',
        'flex-row items-center justify-between',
      ]"
    >
      <div>
        <h2
          :class="[
            'text-lg text-neutral-500',
            'md:text-2xl',
            'dark:text-neutral-400',
          ]"
        >
          {{ title || t('settings.pages.providers.common.section.basic.title') }}
        </h2>
        <div class="text-neutral-400 dark:text-neutral-500">
          <span>{{ description || t('settings.pages.providers.common.section.basic.description') }}</span>
        </div>
      </div>
      <GhostButton
        v-if="onReset"
        size="sm"
        :icon="resetArmed ? 'i-solar:restart-circle-bold' : 'i-solar:restart-circle-linear'"
        :label="resetArmed ? t('settings.pages.data.confirmations.tooltip') : t('settings.pages.providers.common.reset')"
        :class="['shrink-0', resetArmed && 'font-bold text-red-600! dark:text-red-400!']"
        @click="reset"
        @blur="resetArmed = false"
        @pointerleave="(event: PointerEvent) => event.pointerType === 'mouse' && (resetArmed = false)"
      />
    </div>
    <slot />
  </div>
</template>
