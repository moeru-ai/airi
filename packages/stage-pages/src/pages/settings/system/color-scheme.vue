<script setup lang="ts">
import { ColorPalette, Section } from '@proj-airi/stage-ui/components'
import { useSettings } from '@proj-airi/stage-ui/stores/settings'
import { ColorHueRange } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import COLOR_PRESETS from './color-presets.json'

const settings = useSettings()
const { t, tm } = useI18n()

const themePresetOrder = ['default', 'morandi', 'monet', 'japanese', 'nordic', 'chinese'] as const

const themePresets = computed(() => {
  const presets = tm('settings.pages.system.sections.section.theme-presets.presets') as Record<
    (typeof themePresetOrder)[number],
    {
      title: string
      description: string
      colors?: Record<string, string>
    }
  >

  if (!presets || typeof presets !== 'object') {
    return []
  }

  return themePresetOrder
    .map((key) => {
      const preset = presets[key]
      if (!preset)
        return null

      const presetColors = (COLOR_PRESETS as Record<string, Record<string, string | null>>)[key] || {}
      const colors = Object.entries(preset.colors ?? {}).map(([colorKey, name]) => {
        const hex = presetColors[colorKey]

        return {
          key: colorKey,
          name,
          hex: typeof hex === 'string' && hex.length ? hex : undefined,
        }
      })

      return {
        key,
        title: preset.title,
        description: preset.description,
        colors,
      }
    })
    .filter((preset): preset is NonNullable<typeof preset> => Boolean(preset))
})
</script>

<template>
  <Section
    v-motion
    :class="[
      'mb-2',
      'transition-all duration-250 ease-in-out',
    ]"
    :title="t('settings.pages.system.sections.section.custom-color.title')"
    icon="i-solar:pallete-2-bold-duotone"
    :initial="{ opacity: 0, y: 10 }"
    :enter="{ opacity: 1, y: 0 }"
    :duration="250 + (4 * 10)"
    :delay="4 * 50"
  >
    <div
      v-motion
      :class="[
        'flex items-center justify-between',
        'transition-all duration-250 ease-in-out',
      ]"
      :initial="{ opacity: 0, y: 10 }"
      :enter="{ opacity: 1, y: 0 }"
      :duration="250 + (5 * 10)"
      :delay="5 * 50"
    >
      <span class="text-lg font-normal">{{ $t('settings.pages.system.sections.section.custom-color.fields.field.primary-color.label') }}</span>
      <label
        :class="[
          'relative',
          'flex items-center gap-2',
          'cursor-pointer',
        ]"
      >
        <input
          v-model="settings.themeColorsHueDynamic"
          type="checkbox"
          class="peer sr-only"
        >
        <div
          :class="[
            'h-6 w-11',
            'rounded-full',
            'bg-neutral-200',
            'after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full',
            `after:bg-white after:transition-all after:content-['']`,
            'dark:bg-neutral-600',
            'peer-checked:bg-primary-500',
            'peer-checked:after:translate-x-full peer-checked:after:border-white',
          ]"
        />
        {{ $t('settings.pages.system.sections.section.custom-color.fields.field.primary-color.rgb-on.title') }}
      </label>
    </div>
    <ColorHueRange
      v-model="settings.themeColorsHue"
      v-motion
      :initial="{ opacity: 0, y: 10 }"
      :enter="{ opacity: 1, y: 0 }"
      :duration="250 + (6 * 10)"
      :delay="6 * 50"
      :disabled="settings.themeColorsHueDynamic"
    />
    <div
      v-motion
      :class="[
        'color-bar',
        'text-[10px]',
        'transition-all duration-250 ease-in-out',
        'md:text-base',
        'sm:text-xs',
      ]"
      :initial="{ opacity: 0, y: 10 }"
      :enter="{ opacity: 1, y: 0 }"
      :duration="250 + (7 * 10)"
      :delay="7 * 50"
    >
      <span class="bg-primary-50">50</span>
      <span class="bg-primary-100">100</span>
      <span class="bg-primary-200">200</span>
      <span class="bg-primary-300">300</span>
      <span class="bg-primary-400">400</span>
      <span class="bg-primary-500">500</span>
      <div
        v-motion
        :class="[
          'text-white',
          'transition-all duration-250 ease-in-out',
        ]"
        :initial="{ opacity: 0, y: 10 }"
        :enter="{ opacity: 1, y: 0 }"
        :duration="250 + (8 * 10)"
        :delay="8 * 50"
      >
        <span class="bg-primary-600">600</span>
        <span class="bg-primary-700">700</span>
        <span class="bg-primary-800">800</span>
        <span class="bg-primary-900">900</span>
        <span class="bg-primary-950">950</span>
      </div>
    </div>
    <div
      v-motion
      :class="[
        'color-bar transparency-grid',
        'text-[10px]',
        'transition-all duration-250 ease-in-out',
        'md:text-base',
        'sm:text-xs',
      ]"
      :initial="{ opacity: 0, y: 10 }"
      :enter="{ opacity: 1, y: 0 }"
      :duration="250 + (9 * 10)"
      :delay="9 * 50"
    >
      <span class="bg-primary-500/5">500/5</span>
      <span class="bg-primary-500/10">500/10</span>
      <span class="bg-primary-500/20">500/20</span>
      <span class="bg-primary-500/30">500/30</span>
      <span class="bg-primary-500/40">500/40</span>
      <span class="bg-primary-500/50">500/50</span>
      <span class="bg-primary-500/60">500/60</span>
      <span class="bg-primary-500/70">500/70</span>
      <span class="bg-primary-500/80">500/80</span>
      <span class="bg-primary-500/90">500/90</span>
      <span class="bg-primary-500">500</span>
    </div>
  </Section>

  <Section
    v-motion
    :class="[
      'mb-2',
      'transition-all duration-250 ease-in-out',
    ]"
    :title="t('settings.pages.system.sections.section.theme-presets.title')"
    icon="i-solar:magic-stick-2-bold-duotone"
    :initial="{ opacity: 0, y: 10 }"
    :enter="{ opacity: 1, y: 0 }"
    :duration="250 + (10 * 10)"
    :delay="10 * 50"
  >
    <div
      v-for="(preset, i) in themePresets"
      :key="preset.key"
      v-motion
      :class="[
        'w-full',
        'flex flex-col items-start justify-between gap-2',
        'rounded-lg outline-none',
        'bg-neutral-100',
        'px-4 py-3',
        'transition-all duration-250 ease-in-out',
        'md:flex-row md:items-center md:gap-0',
        'dark:bg-neutral-800 dark:hover-bg-neutral-700',
        'hover-bg-neutral-200',
      ]"
      :initial="{ opacity: 0, y: 10 }"
      :enter="{ opacity: 1, y: 0 }"
      :duration="250 + (11 * 10) + (i * 10)"
      :delay="11 * 50 + (i * 50)"
    >
      <div>
        <span class="font-medium">{{ $rt(preset.title) }}</span>
        <div class="text-sm text-neutral-500">
          {{ $rt(preset.description) }}
        </div>
      </div>
      <ColorPalette :colors="preset.colors.map(({ hex, name }) => ({ hex, name: $rt(name) }))" />
    </div>
  </Section>

  <div
    v-motion
    :class="[
      'pointer-events-none',
      'fixed right--15 top-[65dvh] z--1',
      'flex items-center justify-center',
      'text-neutral-200/50',
      'dark:text-neutral-600/20',
    ]"
    :initial="{ scale: 0.9, opacity: 0, rotate: 30 }"
    :enter="{ scale: 1, opacity: 1, rotate: 0 }"
    :duration="250"
  >
    <div class="i-solar:pallete-2-bold-duotone text-60" />
  </div>
</template>

<style scoped>
.color-bar {
  --at-apply: flex of-hidden rounded-lg lh-10 text-center text-black;

  * {
    flex: 1;
  }

  div {
    display: contents;
  }
}

.transparency-grid {
  background-image: linear-gradient(45deg, #ccc 25%, transparent 25%),
    linear-gradient(-45deg, #ccc 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #ccc 75%),
    linear-gradient(-45deg, transparent 75%, #ccc 75%);
  background-size: 20px 20px;
  background-position:
    0 0,
    0 10px,
    10px -10px,
    -10px 0px;
  background-color: #fff;
}
</style>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.color-scheme.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
