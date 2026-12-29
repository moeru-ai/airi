<script setup lang="ts">
import { FieldRange } from '@proj-airi/ui'
import { ref } from 'vue'

import PoppinText from './PoppinText.web.vue'

import {
  createCutePopupAnimator,
  createFadeAnimator,
  createFloatAnimator,
  createPopupAnimator,
  createStackAnimator,
} from './animators'

const text = ref('行こう、七色のキラキラドキドキに向かって！')
const duration = ref(750)

function createStream(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(text)
      let index = 0
      const interval = setInterval(() => {
        if (index < bytes.length) {
          controller.enqueue(bytes.subarray(index, index + 1))
          index++
        }
        else {
          clearInterval(interval)
          controller.close()
        }
      }, 50 + 100 * Math.random())
    },
  })
}

const textStream = createStream('行こう、七色のキラキラドキドキに向かって！')
const emojiStream = createStream('🧑‍🧒🤾‍♀️🚵👨‍🚀👩‍🚀')
const mixedLanguageStream = createStream('g̈각நிกำषिक्षि')
</script>

<template>
  <Story
    title="Poppin'Text"
    group="widgets"
    :layout="{ type: 'grid', width: 500, height: 112 }"
  >
    <template #controls>
      <div class="px-2">
        <FieldRange
          v-model.number="duration"
          :min="50"
          :max="3000"
          :step="50"
          label="Duration"
        />
      </div>
    </template>

    <Variant
      id="fade"
      title="Fade"
    >
      <PoppinText
        :text="text" :animator="createFadeAnimator({ duration })"
        class="font-m-plus-rounded text-2xl font-bold"
      />
    </Variant>

    <Variant
      id="stream"
      title="Stream"
    >
      <PoppinText
        :text="textStream"
        :animator="createFloatAnimator({ duration })"
        class="font-m-plus-rounded text-2xl font-bold"
      />
    </Variant>

    <Variant
      id="emoji-stream"
      title="Emoji stream"
    >
      <PoppinText
        :text="emojiStream"
        :animator="createFloatAnimator({ duration })"
        class="font-m-plus-rounded text-2xl font-bold"
      />
    </Variant>

    <Variant
      id="mixed-language-stream"
      title="Mixed language stream"
    >
      <PoppinText
        :text="mixedLanguageStream"
        :animator="createFloatAnimator({ duration })"
      />
    </Variant>

    <Variant
      id="popup"
      title="Popup"
    >
      <PoppinText
        :text="text"
        :animator="createPopupAnimator({ duration })"
      />
    </Variant>

    <Variant
      id="cute-popup"
      title="Cute Popup"
    >
      <PoppinText
        :text="text"
        :animator="createCutePopupAnimator({ duration })"
      />
    </Variant>

    <Variant
      id="float"
      title="Float"
    >
      <PoppinText
        :text="text"
        :animator="createFloatAnimator({ duration })"
      />
    </Variant>

    <Variant
      id="stack"
      title="Stack"
    >
      <PoppinText
        :text="text"
        :animator="createStackAnimator({ duration })"
      />
    </Variant>
  </Story>
</template>
