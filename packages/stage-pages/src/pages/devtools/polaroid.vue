<script setup lang="ts">
import { Live2DRoot } from '@proj-airi/stage-ui-live2d/components/live2d'
import { Live2DCanvas, Live2DModel } from '@proj-airi/stage-ui-live2d/components/scenes/live2d'
import { useSettingsStageModel } from '@proj-airi/stage-ui/stores/settings/stage-model'
import { Screen } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { ref, watch } from 'vue'

const live2dCanvasRef = ref<InstanceType<typeof Live2DCanvas>>()
const live2dModelRef = ref<InstanceType<typeof Live2DModel>>()

const settingsStore = useSettingsStageModel()
const { stageModelSelected, stageModelSelectedUrl } = storeToRefs(settingsStore)
const motion = ref<string>('idle')
const motionGroupsList = ref<{
  motionName: string
  motionIndex: number
  fileName: string
}[]>([])

function download(href: string, name: string) {
  const link = document.createElement('a')
  link.href = href
  link.download = name
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function handleSetMotion(motionName: string) {
  live2dModelRef.value?.setMotion(motionName)
}

watch(live2dModelRef, (model) => {
  motionGroupsList.value = model?.listMotionGroups() || []
}, { immediate: true })

function handleModelLoaded() {
  if (live2dModelRef.value) {
    live2dModelRef.value?.setMotion(motion.value)
    motionGroupsList.value = live2dModelRef.value.listMotionGroups()
  }
}

function handleShot() {
  if (!live2dCanvasRef.value || !live2dModelRef.value)
    return

  const canvas = live2dCanvasRef.value.canvasElement()
  const dataUrl = canvas!.toDataURL('image/png')
  download(dataUrl, 'live2d-screenshot.png')
}
</script>

<template>
  <div
    :class="[
      'flex flex-col items-center gap-4',
    ]"
  >
    <div class="h-full w-full">
      <Live2DRoot>
        <Screen v-slot="{ width, height }" class="relative min-h-70dvh">
          <Live2DCanvas
            ref="live2dCanvasRef"
            v-slot="{ app }"
            :width="width"
            :height="height"
            :resolution="3"
            class="rounded-full"
          >
            <Live2DModel
              ref="live2dModelRef"
              :model-id="stageModelSelected"
              :model-src="stageModelSelectedUrl"
              :app="app"
              :width="width"
              :height="height"
              :focus-at="{ x: width / 2, y: height / 2 }"
              @model-loaded="handleModelLoaded"
            />
          </Live2DCanvas>
        </Screen>
      </Live2DRoot>
    </div>
    <div>
      <select v-model="motion" class="rounded-lg px-3 py-2" @change="handleSetMotion(motion)">
        <option v-for="motionItem in motionGroupsList" :key="motionItem.motionIndex" :value="motionItem.motionName">
          {{ motionItem.fileName }}
        </option>
      </select>
    </div>
    <div
      :class="[
        'flex items-center justify-center',
        'border-2px border-black rounded-full border-solid',
        'p-1',
        'dark:border-white',
      ]"
    >
      <button
        :class="[
          'h-15 w-15',
          'rounded-full outline-none',
          'bg-black',
          'transition-colors duration-200 ease-in-out',
          'md:h-18 md:w-18',
          'active:bg-neutral-950',
          'dark:bg-white',
          'dark:active:bg-neutral-50',
        ]"
        @click="handleShot"
      />
    </div>
  </div>
</template>
