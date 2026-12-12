<script setup lang="ts">
import type { ModelSettingsRuntimeSnapshot } from './runtime'

import { layer2dControlConfig, useLayer2D } from '@proj-airi/stage-ui-layer2d'
import { Button, FieldCheckbox, FieldCombobox, FieldRange } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { Section } from '../../../layouts'
import { ColorPalette } from '../../../widgets'

const props = withDefaults(defineProps<{
  palette: string[]
  allowExtractColors?: boolean
  runtimeSnapshot: ModelSettingsRuntimeSnapshot
}>(), {
  allowExtractColors: true,
})

const emit = defineEmits<{
  extractColorsFromModel: []
}>()

const { t } = useI18n()
const layer2d = useLayer2D()
const { position, scale, view, idleEnabled, availableViews } = storeToRefs(layer2d)
const canExtractColors = computed(() => props.runtimeSnapshot.canCapturePreview)

const viewOptions = computed(() =>
  availableViews.value.map(item => ({
    label: item === 'bust'
      ? t('settings.layer2d.framing.views.bust')
      : item === 'full'
        ? t('settings.layer2d.framing.views.full')
        : item,
    value: item,
    description: '',
  })),
)

function handleViewSelect(value: string | number | undefined) {
  if (typeof value === 'string' && value.length > 0)
    view.value = value
}
</script>

<template>
  <Section
    :title="t('settings.layer2d.scale-and-position.title')"
    icon="i-solar:scale-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80 dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="true"
  >
    <FieldRange
      v-model="scale"
      as="div"
      :min="layer2dControlConfig.scale.min"
      :max="layer2dControlConfig.scale.max"
      :step="layer2dControlConfig.scale.step"
      :default-value="layer2dControlConfig.scale.default"
      :label="t('settings.layer2d.scale-and-position.scale')"
    />
    <FieldRange
      v-model="position.x"
      as="div"
      :min="layer2dControlConfig.x.min"
      :max="layer2dControlConfig.x.max"
      :step="layer2dControlConfig.x.step"
      :default-value="layer2dControlConfig.x.default"
      :label="t('settings.layer2d.scale-and-position.x')"
    />
    <FieldRange
      v-model="position.y"
      as="div"
      :min="layer2dControlConfig.y.min"
      :max="layer2dControlConfig.y.max"
      :step="layer2dControlConfig.y.step"
      :default-value="layer2dControlConfig.y.default"
      :label="t('settings.layer2d.scale-and-position.y')"
    />
  </Section>

  <Section
    v-if="allowExtractColors"
    :title="t('settings.layer2d.theme-color-from-model.title')"
    icon="i-solar:magic-stick-3-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80 dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <ColorPalette :class="['mx-auto mb-4 mt-2']" :colors="palette.map(hex => ({ hex, name: hex }))" />
    <Button :disabled="!canExtractColors" @click="emit('extractColorsFromModel')">
      {{ t('settings.layer2d.theme-color-from-model.button-extract.title') }}
    </Button>
  </Section>

  <Section
    :title="t('settings.layer2d.framing.title')"
    icon="i-solar:play-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80 dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <FieldCombobox
      v-if="viewOptions.length > 0"
      :model-value="view"
      :options="viewOptions"
      :label="t('settings.layer2d.framing.view')"
      @update:model-value="handleViewSelect"
    />
    <FieldCheckbox
      v-model="idleEnabled"
      :label="t('settings.layer2d.framing.idle-motion')"
    />
  </Section>
</template>
