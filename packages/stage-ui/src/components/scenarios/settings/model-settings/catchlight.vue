<script setup lang="ts">
import type { ModelSettingsRuntimeSnapshot } from './runtime'

import { catchlightControlConfig, useCatchlight } from '@proj-airi/stage-ui-catchlight'
import { Button, FieldCombobox, FieldRange } from '@proj-airi/ui'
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

/** A clip option has a prefix, so a clip name cannot be one of the two modes. */
const RANDOM_OPTION = 'mode:random'
const NONE_OPTION = 'mode:none'
const CLIP_OPTION_PREFIX = 'clip:'

const { t } = useI18n()
const catchlight = useCatchlight()
const { position, scale, idleMode, idleClip, availableClips } = storeToRefs(catchlight)
const canExtractColors = computed(() => props.runtimeSnapshot.canCapturePreview)

const clipOptions = computed(() => [
  { label: t('settings.catchlight.animation.random'), value: RANDOM_OPTION, description: '' },
  { label: t('settings.catchlight.animation.no-clip'), value: NONE_OPTION, description: '' },
  ...availableClips.value.map(clip => ({ label: clip, value: `${CLIP_OPTION_PREFIX}${clip}`, description: '' })),
])
const selectedClip = computed(() => {
  if (idleMode.value === 'random')
    return RANDOM_OPTION
  if (idleMode.value === 'clip' && availableClips.value.includes(idleClip.value))
    return `${CLIP_OPTION_PREFIX}${idleClip.value}`

  return NONE_OPTION
})

function handleClipSelect(value: string | number | undefined) {
  if (typeof value !== 'string')
    return

  if (value.startsWith(CLIP_OPTION_PREFIX)) {
    idleClip.value = value.slice(CLIP_OPTION_PREFIX.length)
    idleMode.value = 'clip'
    return
  }

  idleMode.value = value === RANDOM_OPTION ? 'random' : 'none'
}
</script>

<template>
  <Section
    :title="t('settings.catchlight.scale-and-position.title')"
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
      :min="catchlightControlConfig.scale.min"
      :max="catchlightControlConfig.scale.max"
      :step="catchlightControlConfig.scale.step"
      :default-value="catchlightControlConfig.scale.default"
      :label="t('settings.catchlight.scale-and-position.scale')"
    />
    <FieldRange
      v-model="position.x"
      as="div"
      :min="catchlightControlConfig.x.min"
      :max="catchlightControlConfig.x.max"
      :step="catchlightControlConfig.x.step"
      :default-value="catchlightControlConfig.x.default"
      :label="t('settings.catchlight.scale-and-position.x')"
    />
    <FieldRange
      v-model="position.y"
      as="div"
      :min="catchlightControlConfig.y.min"
      :max="catchlightControlConfig.y.max"
      :step="catchlightControlConfig.y.step"
      :default-value="catchlightControlConfig.y.default"
      :label="t('settings.catchlight.scale-and-position.y')"
    />
  </Section>

  <Section
    v-if="allowExtractColors"
    :title="t('settings.catchlight.theme-color-from-model.title')"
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
      {{ t('settings.catchlight.theme-color-from-model.button-extract.title') }}
    </Button>
  </Section>

  <Section
    v-if="availableClips.length > 0"
    :title="t('settings.catchlight.animation.title')"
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
      :model-value="selectedClip"
      :options="clipOptions"
      :label="t('settings.catchlight.animation.idle-clip')"
      @update:model-value="handleClipSelect"
    />
  </Section>
</template>
