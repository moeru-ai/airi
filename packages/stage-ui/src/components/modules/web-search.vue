<script setup lang="ts">
import type { WebSearchProvider } from '../../tools/web-search'

import { Alert, FieldCheckbox, FieldInput, FieldSelect, SettingsCard } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useWebSearchStore } from '../../stores/modules/web-search'
import { webSearchProviders } from '../../tools/web-search'

const { t } = useI18n()
const webSearchStore = useWebSearchStore()
const { enabled, provider, activeApiKey, configured } = storeToRefs(webSearchStore)
const providers = (Object.keys(webSearchProviders) as WebSearchProvider[]).map(id => ({ label: webSearchProviders[id].label, value: id }))
const apiKeyCopy = computed(() => webSearchProviders[provider.value].apiKeyCopy)
</script>

<template>
  <SettingsCard>
    <FieldCheckbox
      v-model="enabled"
      :label="t('settings.pages.modules.web-search.enable')"
      :description="t('settings.pages.modules.web-search.enable-description')"
    />

    <FieldSelect
      v-model="provider"
      :label="t('settings.pages.modules.web-search.provider')"
      :options="providers"
    />

    <!-- Each service gets a new field, so a key shown in plain text is hidden again after a switch. -->
    <FieldInput
      :key="provider"
      v-model="activeApiKey"
      type="password"
      :label="t(apiKeyCopy.label)"
      :description="t(apiKeyCopy.description)"
      :placeholder="t(apiKeyCopy.placeholder)"
    />

    <Alert
      v-if="configured"
      tone="success"
      :title="t('settings.pages.modules.web-search.configured')"
    />
  </SettingsCard>
</template>
