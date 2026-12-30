<script setup lang="ts">
import type { LocalPolicy } from '@proj-airi/stage-shared/memory-policy'

import { localClientKey } from '@proj-airi/stage-shared/memory-policy'
import { FieldCheckbox } from '@proj-airi/ui'
import { computed, inject, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const client = inject(localClientKey, undefined)?.()
const { t } = useI18n()
const key = 'settings.pages.modules.memory-long-term.local'
const status = computed(() => client?.status.value)
const profile = computed(() => {
  if (status.value?.partition === 'gemini')
    return t('settings.pages.modules.memory-long-term.local.gemini')
  if (status.value?.partition && /^[a-f0-9]{64}$/u.test(status.value.partition))
    return t('settings.pages.modules.memory-long-term.local.direct')
  return t(status.value?.partition === 'conversation' ? `${key}.conversation` : `${key}.sample`)
})
const saving = ref(false)
const available = computed(() => ['ready', 'disabled'].includes(status.value?.state ?? '') && !saving.value)

async function update(field: keyof LocalPolicy, value: boolean) {
  if (!client || !available.value)
    return
  const { enabled, formation, recall } = client.status.value
  saving.value = true
  try {
    await client.update({ enabled, formation, recall, [field]: value })
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <template v-if="status">
    <FieldCheckbox
      :model-value="status.enabled" :disabled="!available"
      :label="t(`${key}.enable`)" :description="t(`${key}.scope`)"
      @update:model-value="update('enabled', !!$event)"
    />
    <FieldCheckbox
      :model-value="status.formation" :disabled="!available || !status.enabled"
      :label="t(`${key}.formation`)" :description="t(`${key}.pause`)"
      @update:model-value="update('formation', !!$event)"
    />
    <FieldCheckbox
      :model-value="status.recall" :disabled="!available || !status.enabled"
      :label="t(`${key}.recall`)" :description="t(`${key}.disclosure`)"
      @update:model-value="update('recall', !!$event)"
    />
    <div :class="['flex flex-wrap items-center justify-between gap-2 text-sm text-neutral-600 dark:text-neutral-300']">
      <span role="status">{{ saving ? t(`${key}.state.starting`) : available ? profile : t(`${key}.state.${status.state}`) }}</span>
      <details>
        <summary :class="['cursor-pointer font-medium']">
          {{ t(`${key}.privacy`) }}
        </summary>
        <p :class="['mt-2']">
          {{ t(`${key}.retention`) }}
        </p>
        <p :class="['mt-2']">
          {{ t(`${key}.provider`) }}
        </p>
      </details>
    </div>
  </template>
</template>
