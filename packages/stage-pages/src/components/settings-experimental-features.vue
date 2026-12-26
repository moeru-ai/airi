<script setup lang="ts">
import { translateMetadata } from '@proj-airi/i18n'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { Alert, Button, FieldCheckbox, FieldSelect } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { experimentSearchKey } from '../pages/settings/system/experimental.search'

const { t } = useI18n()
const sourceLabels = computed(() => ({
  default: t('settings.pages.system.experimental.sources.default'),
  local: t('settings.pages.system.experimental.sources.local'),
  global: t('settings.pages.system.experimental.sources.global'),
  account: t('settings.pages.system.experimental.sources.account'),
}))
const experiments = useFeatureFlagsStore()
</script>

<template>
  <div :class="['flex flex-col gap-4', 'pb-6']">
    <p :class="['text-sm text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.system.experimental.notice') }}
    </p>
    <Alert v-if="experiments.error" tone="warning" live="polite">
      {{ t('settings.pages.system.experimental.load-error') }}
      <template #actions>
        <Button size="sm" :loading="experiments.loading" @click="experiments.refresh()">
          {{ t('settings.pages.system.experimental.retry') }}
        </Button>
      </template>
    </Alert>
    <div v-if="!experiments.features.length" :class="['rounded-xl bg-neutral-50 p-6 dark:bg-neutral-900', 'flex flex-col items-center gap-2 text-center']">
      <div aria-hidden="true" :class="['i-solar:test-tube-bold-duotone', 'size-8 text-primary-500']" />
      <h2 :class="['font-medium']">
        {{ t('settings.pages.system.experimental.empty-title') }}
      </h2>
    </div>
    <section
      v-for="feature in experiments.features"
      :key="feature.key"
      :data-settings-search="experimentSearchKey(feature.key)"
      :class="['flex flex-col gap-3', 'rounded-xl bg-neutral-50 p-4 dark:bg-neutral-900']"
    >
      <FieldCheckbox
        :model-value="feature.enabled"
        :label="translateMetadata(t, feature.titleKey)"
        :description="translateMetadata(t, feature.descriptionKey)"
        @update:model-value="experiments.setPreference(feature.key, $event)"
      />
      <!-- The variants of a feature exclude each other, so the user picks one of them while the feature is on. -->
      <FieldSelect
        v-if="feature.variants && feature.enabled"
        :model-value="feature.variant"
        :label="translateMetadata(t, feature.variants.titleKey)"
        :description="translateMetadata(t, feature.variants.descriptionKey)"
        :options="feature.variants.options.map(option => ({ label: translateMetadata(t, option.titleKey), value: option.value }))"
        @update:model-value="experiments.setVariant(feature.key, $event)"
      />
      <div :class="['flex items-center justify-between gap-3']">
        <p :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ sourceLabels[feature.source] }}
        </p>
        <Button v-if="feature.preference !== undefined" size="sm" @click="experiments.setPreference(feature.key, undefined)">
          {{ t('settings.pages.system.experimental.reset') }}
        </Button>
      </div>
    </section>
    <div :class="['flex justify-end']">
      <Button :loading="experiments.loading" @click="experiments.refresh()">
        {{ t('settings.pages.system.experimental.refresh') }}
      </Button>
    </div>
  </div>
</template>
