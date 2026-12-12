<script setup lang="ts">
import MobileVoiceHoldOverlay from './mobile-voice-hold-overlay.vue'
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
        </div>
        <MobileVoiceHoldOverlay
          open
          zone="send"
          phase="recording"
          :level="0.62"
          elapsed="0:04"
          transcript=""
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="cancel" title="Slide left to cancel">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <MobileVoiceHoldOverlay
          open
          zone="cancel"
          phase="recording"
          :level="0.45"
          elapsed="0:03"
          transcript=""
          transcription-configured
        />
      </div>
    </Variant>

    <Variant id="transcribe-live" title="Slide right · live ASR preview">
      <div :class="['relative h-[780px] w-full bg-neutral-100 p-4 dark:bg-neutral-950']">
        <MobileVoiceHoldOverlay
          open
          zone="transcribe"
          phase="recording"
          :level="0.54"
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
          :level="0.32"
          elapsed="0:02"
          transcript=""
          :transcription-configured="false"
        />
      </div>
    </Variant>
  </Story>
</template>
