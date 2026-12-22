<script setup lang="ts">
import type { StoreGeneric } from 'pinia'

import { Alert, Button, FieldCheckbox, FieldInput, SettingsCard } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'

import { useNumberString } from '../../composables/use-number-string'

interface GamingModuleStore extends StoreGeneric {
  enabled: boolean
  serverAddress: string
  serverPort: number | null
  username: string
  configured: boolean
  saveSettings: () => void
}

interface Props {
  // The gaming store instance with the expected interface (enabled, serverAddress, serverPort, username, configured, saveSettings)
  store: GamingModuleStore
}

const props = defineProps<Props>()
const { t } = useI18n()

// Extract reactive references from the store
const { enabled, serverAddress, serverPort, username, configured } = storeToRefs(props.store)

// Create computed property to handle number to string conversion for the input field
const serverPortString = useNumberString(serverPort)

function saveSettings() {
  props.store.saveSettings()
}
</script>

<template>
  <SettingsCard>
    <FieldCheckbox
      v-model="enabled"
      :label="t('settings.pages.modules.gaming-factorio.enable')"
      :description="t('settings.pages.modules.gaming-factorio.enable-description')"
    />

    <FieldInput
      v-model="serverAddress"
      :label="t('settings.pages.modules.gaming-factorio.server-address')"
      :description="t('settings.pages.modules.gaming-factorio.server-address-description')"
      :placeholder="t('settings.pages.modules.gaming-factorio.server-address-placeholder')"
    />

    <FieldInput
      v-model="serverPortString"
      type="number"
      :min="1"
      :max="65535"
      :step="1"
      :label="t('settings.pages.modules.gaming-factorio.server-port')"
      :description="t('settings.pages.modules.gaming-factorio.server-port-description')"
    />

    <FieldInput
      v-model="username"
      :label="t('settings.pages.modules.gaming-factorio.username')"
      :description="t('settings.pages.modules.gaming-factorio.username-description')"
      :placeholder="t('settings.pages.modules.gaming-factorio.username-placeholder')"
    />

    <div>
      <Button
        :label="t('settings.common.save')"

        @click="saveSettings"
      />
    </div>

    <Alert v-if="configured" tone="success" :class="['mt-4']">
      {{ t('settings.pages.modules.gaming-factorio.configured') }}
    </Alert>
  </SettingsCard>
</template>
