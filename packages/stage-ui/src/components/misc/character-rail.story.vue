<script setup lang="ts">
import type { AiriCard } from '../../types/airiCard'

import { shallowRef, watch } from 'vue'

import sceneUrl from '../../assets/backgrounds/cute-streaming-room-with-pastel-decor.avif'
import CharacterRail from './character-rail.vue'

import { useWindowCharacterStore } from '../../stores/character/window-character'
import { useAiriCardStore } from '../../stores/modules/airi-card'

function card(name: string): AiriCard {
  return {
    name,
    version: '1.0.0',
    extensions: {
      airi: {
        avatarModels: [],
        agents: {},
        modules: {
          consciousness: { provider: '', model: '' },
          speech: { provider: '', model: '', voice_id: '' },
          vision: { provider: '', model: '' },
        },
      },
    },
  }
}

// The fixture characters have no display model, so each avatar shows the first letter of the name.
const cardStore = useAiriCardStore()
const windowCharacterStore = useWindowCharacterStore()
function cast() {
  return new Map([
    ['relu', card('ReLU')],
    ['aria', card('Aria')],
    ['long', card('A character with a very long name')],
  ])
}
cardStore.cards = cast()
cardStore.activeCardId = 'relu'

// With one character, the island shows no marks. Turn this on to see that state.
const oneCharacter = shallowRef(false)
watch(oneCharacter, (one) => {
  cardStore.cards = one ? new Map([['relu', card('ReLU')]]) : cast()
  cardStore.activeCardId = 'relu'
  windowCharacterStore.resetWindowCharacter()
})

const lastEvent = shallowRef('None')
/** Every host makes the pick the active character. The story has no model runtime, so only the mark moves. */
function activate(characterId: string) {
  lastEvent.value = `select: ${characterId}`
  cardStore.activeCardId = characterId
}
</script>

<template>
  <Story title="Character rail" group="misc" :layout="{ type: 'grid', width: 480, height: 448 }">
    <Variant id="floating" title="Floating, opens on hover">
      <div :class="['flex flex-col gap-3 p-4']">
        <div
          :class="['relative h-96 rounded-2xl bg-cover bg-center']"
          :style="{ backgroundImage: `url(${sceneUrl})` }"
        >
          <CharacterRail :class="['absolute left-3 top-1/2 -translate-y-1/2']" @select="activate" @manage="lastEvent = 'manage'" />
        </div>
        <p :class="['text-sm text-neutral-500']">
          Last event: {{ lastEvent }}
        </p>
      </div>
    </Variant>
    <Variant id="docked" title="Docked beside a chat list">
      <div :class="['flex flex-col gap-3 p-4']">
        <div :class="['h-96 w-16 rounded-2xl bg-neutral-100 dark:bg-neutral-900']">
          <CharacterRail variant="docked" :class="['bg-neutral-100 dark:bg-neutral-950/60']" @select="activate" @manage="lastEvent = 'manage'" />
        </div>
        <p :class="['text-sm text-neutral-500']">
          Last event: {{ lastEvent }}
        </p>
      </div>
    </Variant>
    <Variant id="island" title="Island beside the floating chat">
      <template #controls>
        <HstCheckbox v-model="oneCharacter" title="One character" />
      </template>
      <div :class="['flex flex-col gap-3 p-4']">
        <div
          :class="['h-96 flex rounded-2xl bg-cover bg-center p-2']"
          :style="{ backgroundImage: `url(${sceneUrl})` }"
        >
          <CharacterRail variant="island" @select="activate" @manage="lastEvent = 'manage'" />
        </div>
        <p :class="['text-sm text-neutral-500']">
          Last event: {{ lastEvent }}
        </p>
      </div>
    </Variant>
  </Story>
</template>
