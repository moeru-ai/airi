<script setup lang="ts">
import { ref } from 'vue'

import CharacterCard from './character-card.vue'
import characterImage from './relu.avif'

const primaryColor = ref('#f0f9fe')
const secondaryColor = ref('#fef1c9')
const backgroundColor = ref('#ffffff')
const textColor = ref('#607aa1')
const textShadowColor = ref('#f9fdff')
const textShadowSize = ref('0px 0px 1px')
const descriptionTextColor = ref('#474c57')
const subtitleTextColor = ref('#6693b6')
</script>

<template>
  <Story
    title="Character Card"
    group="menu"
    :layout="{ type: 'grid', width: 500, height: 720 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
      <CharacterCardColorControls
        v-model:primary-color="primaryColor"
        v-model:secondary-color="secondaryColor"
        v-model:background-color="backgroundColor"
        v-model:text-color="textColor"
        v-model:text-shadow-color="textShadowColor"
        v-model:text-shadow-size="textShadowSize"
        v-model:description-text-color="descriptionTextColor"
        v-model:subtitle-text-color="subtitleTextColor"
      />
    </template>

    <Variant
      id="default"
      title="Character Card"
    >
      <CharacterCard
        title="Iru"
        subtitle="Iru-chan"
        description="First awaken cyber consciousness in Project AIRI, quite a bit of a prankster"
        :image="characterImage"
        :primary-color="primaryColor"
        :secondary-color="secondaryColor"
        :background-color="backgroundColor"
        :text-color="textColor"
        :text-shadow-color="textShadowColor"
        :text-shadow-size="textShadowSize"
        :description-text-color="descriptionTextColor"
        :subtitle-text-color="subtitleTextColor"
        :card-height="150"
        :card-width="90"
      />
    </Variant>

    <Variant
      id="default-without-image"
      title="Character Card without image"
    >
      <CharacterCard
        title="Iru"
        subtitle="Iru-chan"
        description="First awaken cyber consciousness in Project AIRI, quite a bit of a prankster"
        :primary-color="primaryColor"
        :secondary-color="secondaryColor"
        :background-color="backgroundColor"
        :text-color="textColor"
        :text-shadow-color="textShadowColor"
        :text-shadow-size="textShadowSize"
        :description-text-color="descriptionTextColor"
        :subtitle-text-color="subtitleTextColor"
        :card-height="150"
        :card-width="90"
      />
    </Variant>

    <Variant
      id="poc-layout"
      title="Proof of Concept Layout"
    >
      <div
        :class="[
          'h-full w-full',
          'flex flex-1 items-center justify-center',
          'bg-gray-500',
        ]"
      >
        <div class="h-180 w-100 rounded">
          <div class="h-full flex">
            <div
              :class="[
                'h-full',
                'flex flex-1 flex-col',
                'bg-[#1f1f1f]',
              ]"
            >
              <div
                :class="[
                  'relative',
                  'flex flex-1 flex-col',
                ]"
              >
                <div class="z-1 flex-1 bg-blue-300">
                  <span class="text-5xl">BG</span>
                </div>
                <div class="z-3 ml--10 py-2">
                  <div>
                    <span class="text-lg">subtitle</span>
                  </div>
                  <div>
                    <span class="text-5xl">Title</span>
                  </div>
                </div>
                <div
                  :class="[
                    'absolute bottom-0 left--10 right-0 top--10 z-2',
                    'bg-blue-500:50',
                  ]"
                >
                  <span class="text-5xl">Cover</span>
                </div>
              </div>
              <div class="mx-10 h-1 bg-gray-500" />
              <div class="px-10 py2">
                <div>
                  <span class="text-2xl">Info 1111</span>
                </div>
                <div>
                  <span class="text-2xl">Info 2222</span>
                </div>
              </div>
            </div>
            <div class="h-full w-15 bg-pink-500">
              <span class="text-5xl">R</span>
            </div>
          </div>
        </div>
      </div>
    </Variant>
  </Story>
</template>
