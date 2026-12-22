<script setup lang="ts">
import { Alert, Button, FieldCheckbox, FieldInput } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

defineProps<{ status: 'idle' | 'connecting' | 'ready' | 'error' }>()
const emit = defineEmits<{ check: [] }>()
const enabled = defineModel<boolean>('enabled', { required: true })
const url = defineModel<string>('url', { required: true })
const token = defineModel<string>('token', { required: true })
const { t } = useI18n()
</script>

<template>
  <section :class="['flex flex-col', 'gap-4', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-900', 'p-4']">
    <FieldCheckbox
      v-model="enabled"
      :label="t('settings.pages.memory.subnext.enable')"
      :description="t('settings.pages.memory.subnext.description')"
    />
    <template v-if="enabled">
      <FieldInput
        v-model="url"
        :label="t('settings.pages.memory.subnext.url')"
        :description="t('settings.pages.memory.subnext.url-description')"
        autocomplete="off"
      />
      <FieldInput
        v-model="token"
        type="password"
        :label="t('settings.pages.memory.subnext.token')"
        :description="t('settings.pages.memory.subnext.token-description')"
        autocomplete="off"
      />
      <div>
        <Button :loading="status === 'connecting'" :disabled="!url || !token" @click="emit('check')">
          {{ t('settings.pages.memory.subnext.check') }}
        </Button>
      </div>
      <Alert v-if="status === 'ready'" tone="success" live="polite">
        {{ t('settings.pages.memory.subnext.connected') }}
      </Alert>
      <Alert v-else-if="status === 'error'" tone="danger" live="polite">
        {{ t('settings.pages.memory.subnext.failed') }}
      </Alert>
      <p v-else-if="status === 'idle'" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.memory.subnext.empty') }}
      </p>
    </template>
  </section>
</template>
