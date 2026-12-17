<script setup lang="ts">
import type {
  StageViewErrorPayload,
  StageViewPatch,
  StageViewSnapshotPayload,
} from '@proj-airi/stage-shared/godot-stage'
import type { Live2DContext } from '@proj-airi/stage-ui-live2d'

import type { DisplayModel } from '../../../../stores/display-models'
import type { ModelSettingsRuntimeSnapshot } from './runtime'

import { Alert, Button, Callout, ScrollableArea } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import NoCharacterState from '../../characters/no-character-state.vue'
import Godot from './godot.vue'
import K2DSettings from './k2d-settings.vue'
import Live2D from './live2d.vue'
import MMD from './mmd.vue'
import Spine from './spine.vue'
import Tachie from './tachie.vue'
import VRM from './vrm.vue'

import { useAiriCardStore } from '../../../../stores/modules/airi-card'
import { useSettings } from '../../../../stores/settings'
import { ModelSelectorDialog } from '../../dialogs/model-selector'
import { MODEL_PICKER_SEARCH_KEY, resolveModelSettingsPanelRenderer } from './runtime'

interface ModelSettingsPanelProps {
  allowK2dEditor?: boolean
  palette: string[]
  settingsClass?: string | string[]
  allowExtractColors?: boolean
  runtimeSnapshot: ModelSettingsRuntimeSnapshot
  live2dContext?: Live2DContext
  godotViewSnapshot?: StageViewSnapshotPayload | null
  godotViewError?: StageViewErrorPayload
  godotViewControlsLocked?: boolean
}

interface ModelSettingsPanelEmits {
  draft: [file?: File]
  extractColorsFromModel: []
  patchGodotViewState: [patch: StageViewPatch]
}

const props = withDefaults(defineProps<ModelSettingsPanelProps>(), {
  allowExtractColors: true,
  godotViewControlsLocked: true,
  godotViewSnapshot: null,
})

const emit = defineEmits<ModelSettingsPanelEmits>()

const { t } = useI18n()
const modelSelectorOpen = ref(false)
const settingsStore = useSettings()
const airiCardStore = useAiriCardStore()
const { stageModelRenderer, stageModelSelected, stageModelSelectedDisplayModel } = storeToRefs(settingsStore)

const effectiveRenderer = computed(() => resolveModelSettingsPanelRenderer({
  settingsRenderer: stageModelRenderer.value,
  runtimeRenderer: props.runtimeSnapshot.renderer,
}))

const router = useRouter()
/** A model belongs to a character. A device without characters shows how to create one in place of the picker. */
const noCharacter = computed(() => airiCardStore.ready && !airiCardStore.activeCard)

async function handleModelPick(selectedModel: DisplayModel | undefined) {
  if (noCharacter.value)
    return
  stageModelSelected.value = selectedModel?.id ?? ''
  await airiCardStore.setActiveCardDefaultAvatarModel(selectedModel?.id)
  await settingsStore.updateStageModel()
}
</script>

<template>
  <ScrollableArea
    :class="[
      'z-10',
      settingsClass,
    ]"
  >
    <div :class="['flex flex-col gap-2 p-2']">
      <Callout v-if="effectiveRenderer !== 'k2d'" :label="t('settings.model-select.panel-callout.support-status-header')">
        <i18n-t keypath="settings.model-select.panel-callout.support-status" tag="p">
          <template #select-button>
            <strong>{{ t('settings.model-select.select-model.button') }}</strong>
          </template>
          <template #zip>
            <code>.zip</code>
          </template>
          <template #vrm>
            <code>.vrm</code>
          </template>
          <template #mmd>
            <code>.pmx</code>/<code>.pmd</code>
          </template>
        </i18n-t>
        <p>
          {{ t('settings.model-select.panel-callout.model-type-example') }}
        </p>
        <p v-if="effectiveRenderer === 'tachie'">
          {{ t('settings.tachie.archive-description') }}
        </p>
      </Callout>
      <NoCharacterState
        v-if="noCharacter"
        :class="['rounded-xl', 'bg-neutral-100 dark:bg-neutral-800']"
        @manage="router.push('/settings/airi-card')"
      />
      <div v-else :class="['flex flex-wrap items-center gap-2']">
        <ModelSelectorDialog v-model:show="modelSelectorOpen" :selected-model="stageModelSelectedDisplayModel" @pick="handleModelPick">
          <Button :data-settings-search="MODEL_PICKER_SEARCH_KEY">
            {{ t('settings.model-select.select-model.button') }}
          </Button>
        </ModelSelectorDialog>
        <Button v-if="effectiveRenderer === 'k2d'" variant="secondary" @click="settingsStore.updateStageModel()">
          {{ t('settings.model-select.k2d.reload') }}
        </Button>
        <slot name="actions" />
      </div>
      <template v-if="effectiveRenderer === 'k2d'">
        <Alert v-if="runtimeSnapshot.lastError" tone="danger" :title="runtimeSnapshot.lastError" />
        <K2DSettings
          v-if="stageModelSelectedDisplayModel?.type === 'file'"
          :key="stageModelSelectedDisplayModel.id"
          :file="stageModelSelectedDisplayModel.file"
          :snapshot="runtimeSnapshot.k2d"
          :locked="runtimeSnapshot.controlsLocked"
          :allow-editor="allowK2dEditor"
          @draft="emit('draft', $event)"
        />
      </template>
      <Live2D
        v-if="effectiveRenderer === 'live2d'"
        :allow-extract-colors="allowExtractColors"
        :palette="palette"
        :runtime-snapshot="runtimeSnapshot"
        :live2d-context="live2dContext"
        @extract-colors-from-model="emit('extractColorsFromModel')"
      />
      <VRM
        v-if="effectiveRenderer === 'vrm'"
        :allow-extract-colors="allowExtractColors"
        :palette="palette"
        :runtime-snapshot="runtimeSnapshot"
        @extract-colors-from-model="emit('extractColorsFromModel')"
      />
      <Spine
        v-if="effectiveRenderer === 'spine'"
        :allow-extract-colors="allowExtractColors"
        :palette="palette"
        :runtime-snapshot="runtimeSnapshot"
        @extract-colors-from-model="$emit('extractColorsFromModel')"
      />
      <MMD
        v-if="effectiveRenderer === 'mmd'"
        :allow-extract-colors="allowExtractColors"
        :palette="palette"
        :runtime-snapshot="runtimeSnapshot"
        @extract-colors-from-model="emit('extractColorsFromModel')"
      />
      <Tachie
        v-if="effectiveRenderer === 'tachie'"
        :allow-extract-colors="allowExtractColors"
        :palette="palette"
        :runtime-snapshot="runtimeSnapshot"
        @extract-colors-from-model="emit('extractColorsFromModel')"
      />
      <Godot
        v-if="effectiveRenderer === 'godot'"
        :runtime-snapshot="runtimeSnapshot"
        :view-snapshot="godotViewSnapshot"
        :view-error="godotViewError"
        :view-controls-locked="godotViewControlsLocked"
        @patch-view-state="emit('patchGodotViewState', $event)"
      />
    </div>
  </ScrollableArea>
</template>
