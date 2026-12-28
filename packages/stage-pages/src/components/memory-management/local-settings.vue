<script setup lang="ts">
import type { LocalPolicy } from '@proj-airi/stage-shared/memory-policy'

import { localClientKey } from '@proj-airi/stage-shared/memory-policy'
import { FieldCheckbox } from '@proj-airi/ui'
import { computed, inject, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

const client = inject(localClientKey, undefined)?.()
const { t } = useI18n()
const key = 'settings.pages.modules.memory-long-term.local'
const status = computed(() => client?.status.value)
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
  <section v-if="status" :class="['flex flex-col', 'gap-3 rounded-xl p-4', 'bg-neutral-100 dark:bg-neutral-900']">
    <h2 :class="['font-medium']">
      {{ t(`${key}.title`) }}
    </h2>
    <p role="status">
      {{ t(`${key}.state.${status.state}`) }}
    </p>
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
    <p :class="['text-sm', 'text-neutral-600 dark:text-neutral-300']">
      {{ t(`${key}.retention`) }}
    </p>
    <RouterLink v-if="status.state === 'ready'" to="/settings/modules/memory-long-term-memories" :class="['underline']">
      {{ t(`${key}.manage`) }}
    </RouterLink>
  </section>
</template>
