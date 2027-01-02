<script setup lang="ts">
import { Button } from '@proj-airi/ui'
import {
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
} from 'reka-ui'
import { useI18n } from 'vue-i18n'

/**
 * Asks before the new version of a market character replaces the card. The author's update only shows a notice, so
 * the card changes only after the user confirms here.
 */
interface Props {
  modelValue: boolean
  cardName?: string
}

defineProps<Props>()
const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'confirm'): void
  (e: 'cancel'): void
}>()

const { t } = useI18n()

function handleCancel() {
  emit('update:modelValue', false)
  emit('cancel')
}

// The confirm comes before the close. A parent that cancels on every close can still read the item that waits.
// `AlertDialogAction` would close the dialog before this handler runs, so the button closes it itself.
function handleConfirm() {
  emit('confirm')
  emit('update:modelValue', false)
}
</script>

<template>
  <AlertDialogRoot :open="modelValue" @update:open="emit('update:modelValue', $event)">
    <AlertDialogPortal>
      <AlertDialogOverlay class="fixed inset-0 z-100 bg-black/50 data-[state=closed]:animate-fadeOut data-[state=open]:animate-fadeIn" />
      <AlertDialogContent
        class="fixed left-1/2 top-1/2 z-100 max-w-md w-[calc(100%-2rem)] border border-neutral-200 rounded-xl bg-white p-6 shadow-xl -translate-x-1/2 -translate-y-1/2 data-[state=closed]:animate-contentHide data-[state=open]:animate-contentShow dark:border-neutral-700 dark:bg-neutral-800"
        @interact-outside.prevent
      >
        <AlertDialogTitle class="mb-4 text-xl font-normal">
          {{ t('settings.pages.card.market.update_confirm_title') }}
        </AlertDialogTitle>
        <AlertDialogDescription class="mb-6 flex flex-col gap-2">
          <span>{{ t('settings.pages.card.market.update_confirm_body', { name: cardName || '' }) }}</span>
          <span class="text-sm text-neutral-500 dark:text-neutral-400">{{ t('settings.pages.card.market.update_confirm_notice') }}</span>
        </AlertDialogDescription>

        <div class="flex flex-row justify-end gap-3">
          <AlertDialogCancel as-child>
            <Button
              :label="t('settings.pages.card.market.update_confirm_cancel')"
              @click="handleCancel"
            />
          </AlertDialogCancel>
          <Button
            :label="t('settings.pages.card.market.update_confirm_confirm')"
            variant="primary"
            @click="handleConfirm"
          />
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
