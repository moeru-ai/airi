<script setup lang="ts">
import ProviderAdvancedSettings from './provider-advanced-settings.vue'
</script>

<template>
  <Story
    title="Advanced Settings"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="collapsed"
      title="Collapsed (Default)"
    >
      <ProviderAdvancedSettings>
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Advanced settings content (initially hidden)</p>
        </div>
      </ProviderAdvancedSettings>
    </Variant>

    <Variant
      id="expanded"
      title="Expanded"
    >
      <ProviderAdvancedSettings :initial-visible="true">
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Advanced settings content (initially visible)</p>
        </div>
      </ProviderAdvancedSettings>
    </Variant>

    <Variant
      id="custom-title"
      title="Custom Title"
    >
      <ProviderAdvancedSettings title="Expert Settings">
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Expert settings content</p>
        </div>
      </ProviderAdvancedSettings>
    </Variant>
  </Story>
</template>
