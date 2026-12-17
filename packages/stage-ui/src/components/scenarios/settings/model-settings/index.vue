<script setup lang="ts">
import type { ModelSettingsRuntimeSnapshot } from './runtime'

import { createLive2D } from '@proj-airi/stage-ui-live2d'
import { onUnmounted, ref, shallowRef } from 'vue'

import ModelSettingsPanel from './panel.vue'
import ModelSettingsPreviewStage from './preview-stage.vue'

import { createEmptyModelSettingsRuntimeSnapshot } from './runtime'

withDefaults(defineProps<{
  palette: string[]
  settingsClass?: string | string[]
  allowExtractColors?: boolean
  live2dSceneClass?: string | string[]
  vrmSceneClass?: string | string[]
  spineSceneClass?: string | string[]
  tachieSceneClass?: string | string[]
  mmdSceneClass?: string | string[]
}>(), {
  allowExtractColors: true,
})

defineEmits<{
  (e: 'extractColorsFromModel'): void
}>()

const previewStageRef = ref<{ capturePreviewFrame: () => Promise<Blob | undefined> }>()
const runtimeSnapshot = ref<ModelSettingsRuntimeSnapshot>(createEmptyModelSettingsRuntimeSnapshot())
const k2dDraft = shallowRef<File>()
const live2d = createLive2D()

onUnmounted(() => live2d.dispose())

async function capturePreviewFrame() {
  return previewStageRef.value?.capturePreviewFrame()
}

function handleRuntimeSnapshotChanged(nextSnapshot: ModelSettingsRuntimeSnapshot) {
  runtimeSnapshot.value = nextSnapshot
}

defineExpose({
  capturePreviewFrame,
})
</script>

<template>
  <ModelSettingsPanel
    :allow-extract-colors="allowExtractColors"
    :palette="palette"
    :runtime-snapshot="runtimeSnapshot"
    allow-k2d-editor
    :live2d-context="live2d"
    :settings-class="settingsClass"
    @draft="k2dDraft = $event"
    @extract-colors-from-model="$emit('extractColorsFromModel')"
  />
  <ModelSettingsPreviewStage
    ref="previewStageRef"
    :k2d-draft="k2dDraft"
    :live2d-context="live2d"
    :live2d-scene-class="live2dSceneClass"
    :vrm-scene-class="vrmSceneClass"
    :spine-scene-class="spineSceneClass"
    :tachie-scene-class="tachieSceneClass"
    :mmd-scene-class="mmdSceneClass"
    @runtime-snapshot-changed="handleRuntimeSnapshotChanged"
  />
</template>
