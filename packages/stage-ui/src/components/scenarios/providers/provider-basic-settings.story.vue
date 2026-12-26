<script setup lang="ts">
import ProviderBasicSettings from './provider-basic-settings.vue'
</script>

<template>
  <Story
    title="Basic Settings"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="default"
      title="Default"
    >
      <ProviderBasicSettings>
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Settings content goes here</p>
        </div>
      </ProviderBasicSettings>
    </Variant>

    <Variant
      id="with-title-description"
      title="With Title & Description"
    >
      <ProviderBasicSettings
        title="Custom Title"
        description="Custom description for this section"
      >
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Settings content goes here</p>
        </div>
      </ProviderBasicSettings>
    </Variant>

    <Variant
      id="with-reset"
      title="With Reset Button"
    >
      <ProviderBasicSettings
        title="Basic Settings"
        description="Essential settings for this provider"
      >
        <div class="border border-neutral-200 rounded p-4 dark:border-neutral-800">
          <p>Settings content goes here</p>
        </div>
      </ProviderBasicSettings>
    </Variant>
  </Story>
</template>
