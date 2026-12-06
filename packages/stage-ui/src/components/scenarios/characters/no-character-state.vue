<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { Button } from '@proj-airi/ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { useAiriCardStore } from '../../../stores/modules/airi-card'

/**
 * Tells that the device has no character, and offers to create one.
 *
 * Use when:
 * - A chat, the Stage, a conversation list, or a character menu needs a character and the device has none,
 *   for example after the user deleted every character.
 *
 * Expects:
 * - The host handles `manage`, usually by opening the character settings, where the user creates or imports one.
 */
withDefaults(defineProps<{
  /** `compact` fits a narrow menu or rail: no description and small buttons. */
  size?: 'default' | 'compact'
  /** `false` hides "Create or import" on a page that already offers both, such as the character settings. */
  showManage?: boolean
}>(), {
  size: 'default',
  showManage: true,
})

const emit = defineEmits<{
  /** The user wants to create or import a character in the character settings. */
  (event: 'manage'): void
}>()

const { t } = useI18n()
const cardStore = useAiriCardStore()
const creating = ref(false)
const failed = ref(false)

async function createFromTemplate() {
  creating.value = true
  failed.value = false
  try {
    await cardStore.createCharacterFromTemplate()
  }
  catch (error) {
    failed.value = true
    console.error('[no-character-state] Could not create a character from the template:', errorMessageFrom(error))
  }
  finally {
    creating.value = false
  }
}
</script>

<template>
  <div
    data-testid="no-character-state"
    :class="[
      'flex flex-col items-center text-center',
      size === 'compact' ? 'gap-2 p-3' : 'gap-3 p-6',
    ]"
  >
    <div :class="['flex flex-col gap-1']">
      <p :class="['font-medium text-neutral-800 dark:text-neutral-100', size === 'compact' ? 'text-sm' : 'text-base']">
        {{ t('stage.no-character.title') }}
      </p>
      <p v-if="size === 'default'" :class="['max-w-72 text-sm text-neutral-500 dark:text-neutral-400']">
        {{ t('stage.no-character.description') }}
      </p>
    </div>
    <div :class="['flex flex-wrap items-center justify-center gap-2']">
      <Button
        variant="primary"
        :size="size === 'compact' ? 'sm' : 'md'"
        icon="i-solar:magic-stick-3-linear"
        :loading="creating"
        :label="creating ? t('stage.no-character.creating') : t('stage.no-character.create')"
        @click="createFromTemplate"
      />
      <Button
        v-if="showManage"
        :size="size === 'compact' ? 'sm' : 'md'"
        :label="t('stage.no-character.manage')"
        @click="emit('manage')"
      />
    </div>
    <p v-if="failed" role="alert" :class="['text-sm text-red-600 dark:text-red-400']">
      {{ t('stage.no-character.failed') }}
    </p>
  </div>
</template>
