<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

import MobileVoiceHoldOverlay from './mobile-voice-hold-overlay.vue'

// Feed a deterministic 20 Hz voice envelope so the canvas waveform renders realistic speech bars in Histoire.
const SAMPLE_ENVELOPE = [
  0.18,
  0.34,
  0.62,
  0.86,
  0.74,
  0.48,
  0.26,
  0.42,
  0.78,
  0.94,
  0.82,
  0.55,
  0.32,
  0.22,
  0.52,
  0.88,
  0.96,
  0.68,
  0.44,
  0.28,
  0.64,
  0.84,
  0.58,
  0.36,
]

const simulatedLevel = ref(0.24)
let sampleIndex = 0
let timer: ReturnType<typeof setInterval> | undefined

onMounted(() => {
  timer = setInterval(() => {
    sampleIndex = (sampleIndex + 1) % SAMPLE_ENVELOPE.length
    simulatedLevel.value = SAMPLE_ENVELOPE[sampleIndex]!
  }, 50)
})

onBeforeUnmount(() => {
  if (timer)
    clearInterval(timer)
})
</script>

<template>
  <Story
    title="Mobile Voice Hold Overlay"
    group="chat"
    :layout="{ type: 'single', iframe: true }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="send" title="Release to send">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <div :class="['space-y-3 pt-10 text-sm text-neutral-700 dark:text-neutral-300']">
          <div :class="['max-w-[75%] rounded-2xl bg-white px-4 py-3 shadow-sm dark:bg-neutral-900']">
            帮我把移动端语音输入改成微信那种按住说话和自动转文字。
          </div>
          <div :class="['ml-auto max-w-[72%] rounded-2xl bg-primary-500/15 px-4 py-3 text-neutral-800 dark:bg-primary-400/20 dark:text-neutral-100']">
            好的，已切换为按住说话全屏浮层，松开发送并自动展示转写。
          </div>
        </div>
        <MobileVoiceHoldOverlay
          open
          zone="send"
          phase="recording"
          :level="simulatedLevel"
          elapsed="0:04"
          transcript=""
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="cancel" title="Slide left to cancel">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <div :class="['space-y-3 pt-10 text-sm text-neutral-700 dark:text-neutral-300']">
          <div :class="['max-w-[75%] rounded-2xl bg-white px-4 py-3 shadow-sm dark:bg-neutral-900']">
            帮我把移动端语音输入改成微信那种按住说话和自动转文字。
          </div>
        </div>
        <MobileVoiceHoldOverlay
          open
          zone="cancel"
          phase="recording"
          :level="simulatedLevel"
          elapsed="0:03"
          transcript=""
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="transcribe-live" title="Slide right · live ASR preview">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <div :class="['space-y-3 pt-10 text-sm text-neutral-700 dark:text-neutral-300']">
          <div :class="['max-w-[75%] rounded-2xl bg-white px-4 py-3 shadow-sm dark:bg-neutral-900']">
            帮我把移动端语音输入改成微信那种按住说话和自动转文字。
          </div>
        </div>
        <MobileVoiceHoldOverlay
          open
          zone="transcribe"
          phase="recording"
          :level="simulatedLevel"
          elapsed="0:06"
          transcript="帮我把今天下午的日程整理一下，顺便发个提醒。"
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="transcribe-processing" title="Slide right · settling ASR">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <MobileVoiceHoldOverlay
          open
          zone="transcribe"
          phase="processing"
          :level="0"
          elapsed="0:06"
          transcript="帮我把今天下午的日程整理一下"
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="transcribe-unconfigured" title="Slide right · ASR unconfigured">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <MobileVoiceHoldOverlay
          open
          zone="transcribe"
          phase="recording"
          :level="simulatedLevel"
          elapsed="0:02"
          transcript=""
          :transcription-configured="false"
        />
      </div>
    </Variant>
  </Story>
</template>
