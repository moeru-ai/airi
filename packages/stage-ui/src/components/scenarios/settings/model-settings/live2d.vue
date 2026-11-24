<script setup lang="ts">
import type { Live2DContext, Live2DMotionDriver } from '@proj-airi/stage-ui-live2d'
import type { SelectTabOption } from '@proj-airi/ui'

import type { ModelSettingsRuntimeSnapshot } from './runtime'

import { defaultLive2DFocusFollowOptions, defaultModelParameters, useLive2dParams, useSettingsLive2d } from '@proj-airi/stage-ui-live2d'
import { Button, Checkbox, FieldCheckbox, FieldCombobox, FieldRange, SelectTab } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import MagicMotionSettings from '../../../../features/motions/live2d/components/magic-settings.vue'
import Live2DExpressionList from './live2d-expression-list.vue'
import Live2DInputMappingSettings from './live2d-input-mapping-settings.vue'

import { useSettings } from '../../../../stores/settings'
import { formatPercent } from '../../../../utils/format-percent'
import { PropertyPoint } from '../../../data-pane'
import { Section } from '../../../layouts'
import { ColorPalette } from '../../../widgets'
import { resolveModelSettingsLive2DInputMapping } from './runtime'
import { useLive2DModelSettings } from './use-live2d-model-settings'

const props = withDefaults(defineProps<{
  palette: string[]
  allowExtractColors?: boolean
  runtimeSnapshot: ModelSettingsRuntimeSnapshot
  live2dContext?: Live2DContext
}>(), {
  allowExtractColors: true,
})
defineEmits<{
  extractColorsFromModel: []
}>()

const { t } = useI18n()

const settings = useSettingsLive2d()
const { stageModelSelected } = storeToRefs(useSettings())
const inputMapping = computed(() => props.live2dContext?.inputMapping.value
  ?? resolveModelSettingsLive2DInputMapping(props.runtimeSnapshot, stageModelSelected.value))
const {
  live2dMotionDriver,
  live2dInputMappingMode,
  live2dEyeTracking,
  live2dModelEyeOffset,
  live2dFocusSmoothing,
  live2dFocusHeadStrength,
  live2dFocusEyeStrength,
  live2dAutoBlinkEnabled,
  live2dExpressionEnabled,
  live2dShadowEnabled,
  live2dMaxFps,
  live2dRenderScale,
  live2dForceIdleEyeAnimation,
} = storeToRefs(settings)

const motionDriverOptions = computed<SelectTabOption<Live2DMotionDriver>[]>(() => [
  {
    value: 'universal',
    label: t('settings.live2d.animation.motion-driver.options.universal.title'),
    description: t('settings.live2d.animation.motion-driver.options.universal.description'),
  },
  {
    value: 'magic',
    label: t('settings.live2d.animation.motion-driver.options.magic.title'),
    description: t('settings.live2d.animation.motion-driver.options.magic.description'),
  },
])

interface ModelParameter {
  id: keyof typeof defaultModelParameters
  label: () => string
  min: number
  max: number
  step: number
}

/** The parameters that the owner can set by hand, by the part of the character that they move. */
const parameterGroups: { id: string, title: () => string, parameters: ModelParameter[] }[] = [
  {
    id: 'head',
    title: () => t('settings.live2d.parameters.groups.head'),
    parameters: [
      { id: 'angleX', label: () => t('settings.live2d.parameters.values.angle-x'), min: -30, max: 30, step: 0.1 },
      { id: 'angleY', label: () => t('settings.live2d.parameters.values.angle-y'), min: -30, max: 30, step: 0.1 },
      { id: 'angleZ', label: () => t('settings.live2d.parameters.values.angle-z'), min: -30, max: 30, step: 0.1 },
    ],
  },
  {
    id: 'eyes',
    title: () => t('settings.live2d.parameters.groups.eyes'),
    parameters: [
      { id: 'leftEyeOpen', label: () => t('settings.live2d.parameters.values.left-eye-open'), min: 0, max: 1, step: 0.01 },
      { id: 'rightEyeOpen', label: () => t('settings.live2d.parameters.values.right-eye-open'), min: 0, max: 1, step: 0.01 },
      { id: 'leftEyeSmile', label: () => t('settings.live2d.parameters.values.left-eye-smile'), min: 0, max: 1, step: 0.01 },
      { id: 'rightEyeSmile', label: () => t('settings.live2d.parameters.values.right-eye-smile'), min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'eyebrows',
    title: () => t('settings.live2d.parameters.groups.eyebrows'),
    parameters: [
      { id: 'leftEyebrowLR', label: () => t('settings.live2d.parameters.values.left-eyebrow-lr'), min: -1, max: 1, step: 0.01 },
      { id: 'rightEyebrowLR', label: () => t('settings.live2d.parameters.values.right-eyebrow-lr'), min: -1, max: 1, step: 0.01 },
      { id: 'leftEyebrowY', label: () => t('settings.live2d.parameters.values.left-eyebrow-y'), min: -1, max: 1, step: 0.01 },
      { id: 'rightEyebrowY', label: () => t('settings.live2d.parameters.values.right-eyebrow-y'), min: -1, max: 1, step: 0.01 },
      { id: 'leftEyebrowAngle', label: () => t('settings.live2d.parameters.values.left-eyebrow-angle'), min: -1, max: 1, step: 0.01 },
      { id: 'rightEyebrowAngle', label: () => t('settings.live2d.parameters.values.right-eyebrow-angle'), min: -1, max: 1, step: 0.01 },
      { id: 'leftEyebrowForm', label: () => t('settings.live2d.parameters.values.left-eyebrow-form'), min: -1, max: 1, step: 0.01 },
      { id: 'rightEyebrowForm', label: () => t('settings.live2d.parameters.values.right-eyebrow-form'), min: -1, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'mouth',
    title: () => t('settings.live2d.parameters.groups.mouth'),
    parameters: [
      { id: 'mouthOpen', label: () => t('settings.live2d.parameters.values.mouth-open'), min: 0, max: 1, step: 0.01 },
      { id: 'mouthForm', label: () => t('settings.live2d.parameters.values.mouth-form'), min: -1, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'face',
    title: () => t('settings.live2d.parameters.groups.face'),
    parameters: [
      { id: 'cheek', label: () => t('settings.live2d.parameters.values.cheek'), min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'body',
    title: () => t('settings.live2d.parameters.groups.body'),
    parameters: [
      { id: 'bodyAngleX', label: () => t('settings.live2d.parameters.values.body-angle-x'), min: -10, max: 10, step: 0.1 },
      { id: 'bodyAngleY', label: () => t('settings.live2d.parameters.values.body-angle-y'), min: -10, max: 10, step: 0.1 },
      { id: 'bodyAngleZ', label: () => t('settings.live2d.parameters.values.body-angle-z'), min: -10, max: 10, step: 0.1 },
      { id: 'breath', label: () => t('settings.live2d.parameters.values.breath'), min: 0, max: 1, step: 0.01 },
    ],
  },
]

const live2d = useLive2dParams()
const {
  scale,
  position,
  modelParameters,
} = storeToRefs(live2d)

const {
  expressionItems,
  canActivateExpressions,
  hasActiveExpressionPreview,
  setExpressionPreview,
  setExpressionAvailableToAiri,
  stopOwnedExpressionPreviews,
  selectedRuntimeMotion,
  runtimeMotionOptions,
  selectIdleMotion,
  blinkMode: live2dBlinkMode,
  resetToDefaultParameters,
  clearingCache,
  clearModelCache,
  canExtractColors,
} = useLive2DModelSettings({
  runtimeSnapshot: () => props.runtimeSnapshot,
  live2dContext: () => props.live2dContext,
})

const fpsOptions = computed(() => [
  { value: 30, label: '30' },
  { value: 60, label: '60' },
  { value: 0, label: t('settings.live2d.parameters.fps.options.unlimited') },
])
const blinkModeOptions = computed(() => [
  {
    value: 'auto',
    label: t('settings.live2d.animation.auto-blink.title'),
    description: t('settings.live2d.animation.auto-blink.description'),
  },
  {
    value: 'force',
    label: t('settings.live2d.animation.force-auto-blink.title'),
    description: t('settings.live2d.animation.force-auto-blink.description'),
  },
])

// async function patchMotionMap(source: File, motionMap: Record<string, string>): Promise<File> {
//   if (!Object.keys(motionMap).length)
//     return source

//   const jsZip = new JSZip()
//   const zip = await jsZip.loadAsync(source)
//   const fileName = Object.keys(zip.files).find(key => key.endsWith('model3.json'))
//   if (!fileName) {
//     throw new Error('model3.json not found')
//   }

//   const model3Json = await zip.file(fileName)!.async('string')
//   const model3JsonObject = JSON.parse(model3Json)

//   const motions: Record<string, { File: string }[]> = {}
//   Object.entries(motionMap).forEach(([key, value]) => {
//     if (motions[value]) {
//       motions[value].push({ File: key })
//       return
//     }
//     motions[value] = [{ File: key }]
//   })

//   model3JsonObject.FileReferences.Motions = motions

//   zip.file(fileName, JSON.stringify(model3JsonObject, null, 2))
//   const zipBlob = await zip.generateAsync({ type: 'blob' })

//   return new File([zipBlob], source.name, {
//     type: source.type,
//     lastModified: source.lastModified,
//   })
// }

// async function saveMotionMap() {
//   const fileFromIndexedDB = await localforage.getItem<File>('live2dModel')
//   if (!fileFromIndexedDB) {
//     return
//   }

//   const patchedFile = await patchMotionMap(fileFromIndexedDB, motionMap.value)
//   modelFile.value = patchedFile
// }
</script>

<template>
  <Section
    :title="t('settings.live2d.scale-and-position.title')"
    icon="i-solar:scale-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="true"
  >
    <FieldRange v-model="scale" as="div" :min="0.1" :max="3" :step="0.01" :label="t('settings.live2d.scale-and-position.scale')" :default-value="1" />
    <FieldRange v-model="position.x" as="div" :min="-3000" :max="3000" :step="1" :label="t('settings.live2d.scale-and-position.x')" :default-value="0" />
    <FieldRange v-model="position.y" as="div" :min="-3000" :max="3000" :step="1" :label="t('settings.live2d.scale-and-position.y')" :default-value="0" />
  </Section>
  <Section
    v-if="allowExtractColors"
    :title="t('settings.live2d.theme-color-from-model.title')"
    icon="i-solar:magic-stick-3-bold-duotone"
    inner-class="text-sm"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <p class="text-neutral-500 dark:text-neutral-400">
      {{ t('settings.live2d.theme-color-from-model.description') }}
    </p>
    <ColorPalette class="mx-auto mb-4 mt-2" :colors="palette.map(hex => ({ hex, name: hex }))" />
    <Button :disabled="!canExtractColors" @click="$emit('extractColorsFromModel')">
      {{ t('settings.live2d.theme-color-from-model.button-extract.title') }}
    </Button>
  </Section>
  <!-- <Section
    v-if="modelFile"
    :title="t('settings.live2d.edit-motion-map.title')"
    icon="i-solar:face-scan-circle-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <div v-for="motion in availableMotions" :key="motion.fileName" flex items-center justify-between text-sm>
      <span font-medium font-mono>{{ motion.fileName }}</span>

      <div flex gap-2>
        <select v-model="motionMap[motion.fileName]">
          <option v-for="emotion in Object.keys(Emotion)" :key="emotion">
            {{ emotion }}
          </option>
        </select>

        <Button
          class="form-control"
          @click="currentMotion = { group: motion.motionName, index: motion.motionIndex }"
        >
          Play
        </Button>
      </div>
    </div>
    <Button @click="saveMotionMap">
      Save and patch
    </Button>
    <a
      mt-2 block :href="exportObjectUrl"
      :download="`${modelFile?.name || 'live2d'}-motion-edited.zip`"
    >
      <Button w-full>Export</button>
    </a>
  </Section> -->
  <Section
    :title="t('settings.live2d.animation.title')"
    icon="i-solar:settings-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <Live2DInputMappingSettings
      v-model="live2dInputMappingMode"
      :mapping="inputMapping"
      :loading="props.runtimeSnapshot.phase === 'pending' || props.runtimeSnapshot.phase === 'loading' || props.runtimeSnapshot.phase === 'binding'"
      :disabled="props.runtimeSnapshot.controlsLocked"
    />
    <label :class="['flex flex-wrap gap-4']">
      <div :class="['min-w-0 flex-1']">
        <div :class="['flex items-center gap-1 text-sm font-medium']">
          {{ t('settings.live2d.animation.motion-driver.title') }}
        </div>
        <div :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.live2d.animation.motion-driver.description') }}
        </div>
      </div>
      <SelectTab
        v-model="live2dMotionDriver"
        :options="motionDriverOptions"
        size="sm"
        :class="['shrink-0']"
      />
    </label>
    <MagicMotionSettings v-if="live2dMotionDriver === 'magic'" />
    <FieldCheckbox
      v-model="live2dEyeTracking"
      :label="t('settings.live2d.animation.focus.title')"
      :description="t('settings.live2d.animation.focus.description')"
      placement="right"
    />
    <div v-if="live2dMotionDriver === 'universal' && live2dEyeTracking" :class="['grid grid-cols-4']">
      <PropertyPoint
        v-model:x="live2dModelEyeOffset.x"
        v-model:y="live2dModelEyeOffset.y"

        :x-config="{ min: -100, max: 100, step: 0.01, label: 'X', formatValue: (val: number) => val?.toFixed(2) }"
        :y-config="{ min: -100, max: 100, step: 0.01, label: 'Y', formatValue: (val: number) => val?.toFixed(2) }"
      >
        <template #label>
          <p class="text-xs text-neutral-500 dark:text-neutral-400">
            {{ t('settings.live2d.animation.focus.offset') }}
          </p>
        </template>
      </PropertyPoint>
    </div>
    <template v-if="live2dMotionDriver === 'universal' && live2dEyeTracking">
      <FieldRange
        v-model="live2dFocusSmoothing"
        as="div"
        :min="0"
        :max="1"
        :step="0.05"
        :label="t('settings.live2d.animation.focus.smoothing.title')"
        :description="t('settings.live2d.animation.focus.smoothing.description')"
        :format-value="value => `${value.toFixed(2)} s`"
        :default-value="defaultLive2DFocusFollowOptions.smoothingSeconds"
      />
      <FieldRange
        v-model="live2dFocusHeadStrength"
        as="div"
        :min="0"
        :max="1"
        :step="0.05"
        :label="t('settings.live2d.animation.focus.head-strength.title')"
        :description="t('settings.live2d.animation.focus.head-strength.description')"
        :format-value="formatPercent"
        :default-value="defaultLive2DFocusFollowOptions.headStrength"
      />
      <FieldRange
        v-model="live2dFocusEyeStrength"
        as="div"
        :min="0"
        :max="1"
        :step="0.05"
        :label="t('settings.live2d.animation.focus.eye-strength.title')"
        :description="t('settings.live2d.animation.focus.eye-strength.description')"
        :format-value="formatPercent"
        :default-value="defaultLive2DFocusFollowOptions.eyeStrength"
      />
    </template>
    <FieldCheckbox
      v-model="live2dForceIdleEyeAnimation"
      :label="t('settings.live2d.animation.force-idle-eye-animation.title')"
      :description="t('settings.live2d.animation.force-idle-eye-animation.description')"
      :disabled="live2dMotionDriver === 'magic'"
      placement="right"
    />
    <FieldCheckbox
      v-model="live2dAutoBlinkEnabled"
      :label="t('settings.live2d.animation.blink-enable.title')"
      :description="t('settings.live2d.animation.blink-enable.description')"
      placement="right"
    />
    <label v-if="live2dAutoBlinkEnabled" class="flex flex-wrap gap-4">
      <div class="flex-1">
        <div
          :class="[
            'flex items-center gap-1',
            'text-sm font-medium',
          ]"
        >
          {{ t('settings.live2d.animation.blink-mode.title') }}
        </div>
        <div class="text-xs text-neutral-500 dark:text-neutral-400">
          {{ t('settings.live2d.animation.blink-mode.description') }}
        </div>
      </div>
      <SelectTab v-model="live2dBlinkMode" :options="blinkModeOptions" size="sm" :class="['shrink-0']" />
    </label>
    <FieldCombobox
      v-model="selectedRuntimeMotion"
      :label="t('settings.live2d.animation.idle-motion.title')"
      :options="runtimeMotionOptions"
      :placeholder="t('settings.live2d.animation.idle-motion.placeholder')"
      :select-class="['w-full']"
      :content-min-width="256"
      :disabled="live2dMotionDriver === 'magic'"
      @update:model-value="selectIdleMotion"
    >
      <template #empty>
        {{ t('settings.live2d.animation.idle-motion.no-motion') }}
      </template>
    </FieldCombobox>
  </Section>
  <Section
    :title="t('settings.live2d.parameters.title')"
    icon="i-solar:settings-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <FieldRange
      v-model="live2dRenderScale"
      as="div"
      :min="0.5"
      :max="2"
      :step="0.25"
      :label="t('settings.live2d.parameters.render-scale.title')"
    />

    <label class="flex flex-wrap gap-4">
      <div class="flex-1">
        <div
          :class="[
            'flex items-center gap-1',
            'text-sm font-medium',
          ]"
        >
          <slot name="label">
            {{ t('settings.live2d.parameters.fps.title') }}
          </slot>
        </div>
        <div class="text-xs text-neutral-500 dark:text-neutral-400">
          <slot name="description">
            {{ t('settings.live2d.parameters.fps.description') }}
          </slot>
        </div>
      </div>
      <SelectTab v-model="live2dMaxFps" :options="fpsOptions" size="sm" :class="['shrink-0']" />
    </label>

    <div
      :class="[
        'mt-4',
        'flex items-center justify-between',
      ]"
    >
      <span class="text-sm">{{ t('settings.live2d.parameters.shadow') }}</span>
      <Checkbox v-model="live2dShadowEnabled" />
    </div>

    <Button

      class="mt-4 w-full"
      @click="resetToDefaultParameters"
    >
      {{ t('settings.live2d.parameters.reset-parameters') }}
    </Button>

    <Button

      class="mt-2 w-full"
      :disabled="clearingCache"
      :loading="clearingCache"
      @click="clearModelCache"
    >
      {{ t('settings.live2d.clear-model-cache') }}
    </Button>

    <template v-for="group in parameterGroups" :key="group.id">
      <div :class="['mb-2 mt-4', 'text-xs font-semibold', 'text-neutral-500 dark:text-neutral-400']">
        {{ group.title() }}
      </div>
      <FieldRange
        v-for="parameter in group.parameters"
        :key="parameter.id"
        v-model="modelParameters[parameter.id]"
        as="div"
        :min="parameter.min"
        :max="parameter.max"
        :step="parameter.step"
        :label="parameter.label()"
        :default-value="defaultModelParameters[parameter.id]"
      />
    </template>
  </Section>
  <Section
    :title="t('settings.live2d.expressions.title')"
    icon="i-solar:face-scan-circle-bold-duotone"
    :class="[
      'rounded-xl',
      'bg-white/80  dark:bg-black/75',
      'backdrop-blur-lg',
    ]"
    size="sm"
    :expand="false"
  >
    <div class="flex items-center justify-between">
      <span class="text-sm text-neutral-600 dark:text-neutral-400">{{ t('settings.live2d.expressions.override-toggle') }}</span>
      <Checkbox v-model="live2dExpressionEnabled" />
    </div>
    <div
      v-if="!live2dExpressionEnabled" :class="[
        'py-2',
        'text-xs text-neutral-500',
        'dark:text-neutral-400',
      ]"
    >
      {{ t('settings.live2d.expressions.sdk-preset-preserved-notice') }}
    </div>
    <div :class="['py-2 text-xs opacity-60']">
      {{ t('settings.live2d.expressions.description') }}
    </div>
    <template v-if="expressionItems.length === 0">
      <div
        :class="[
          'py-2',
          'text-sm text-neutral-500',
          'dark:text-neutral-400',
        ]"
      >
        {{ t('settings.live2d.expressions.no-expression') }}
      </div>
    </template>
    <template v-else>
      <Live2DExpressionList
        :items="expressionItems"
        @set-active="setExpressionPreview"
        @set-available-to-airi="setExpressionAvailableToAiri"
      />

      <div class="mt-4 flex gap-2">
        <Button
          :disabled="!canActivateExpressions || !hasActiveExpressionPreview"
          @click="stopOwnedExpressionPreviews"
        >
          {{ t('settings.live2d.expressions.reset') }}
        </Button>
      </div>
    </template>
  </Section>
</template>
