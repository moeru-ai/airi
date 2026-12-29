<script setup lang="ts">
import ProviderAdvancedSettings from './provider-advanced-settings.vue'
import ProviderBasicSettings from './provider-basic-settings.vue'
import ProviderSettingsContainer from './provider-settings-container.vue'
</script>

<template>
  <Story
    title="Settings Container"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="empty"
      title="Empty"
    >
      <ProviderSettingsContainer>
        <div class="p-4">
          <p>Container content goes here</p>
        </div>
      </ProviderSettingsContainer>
    </Variant>

    <Variant
      id="with-sections"
      title="With Sections"
    >
      <ProviderSettingsContainer>
        <ProviderBasicSettings
          title="Basic"
          description="Essential settings"
        >
          <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
            <p>Basic settings content</p>
          </div>
        </ProviderBasicSettings>

        <ProviderAdvancedSettings title="Advanced">
          <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
            <p>Advanced settings content</p>
          </div>
        </ProviderAdvancedSettings>
      </ProviderSettingsContainer>
    </Variant>
  </Story>
</template>
