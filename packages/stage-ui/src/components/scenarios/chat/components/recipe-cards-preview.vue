<script setup lang="ts">
import type { BubblePart } from '../../../../libs/bubble-cards'
import type { RecipeCard } from '../../../../stores/recipes'
import type { LoadedRecipeCards, RecipeCardSource } from '../recipe-cards'

import { isEqual } from 'es-toolkit'
import { computed } from 'vue'

import ChatBubblePart from './bubble-part.vue'

import { recipeCardKind } from '../../../../libs/bubble-cards'
import { useRecipeCards } from '../recipe-cards'

/**
 * The cards of a recipe, each drawn with its example: a proposal in the chat, a row of the Recipes page, or the form of
 * the edit page. The owner can press them, and they keep their state here, so the owner sees the cards work before
 * saving or while editing the code. They send nothing and store nothing.
 */
const props = withDefaults(defineProps<{
  source: {
    /** Names the source of the cards in their kinds, so the cards of two previews never meet. */
    id: string
    module?: string
    cards: RecipeCard[]
    shown?: RecipeCardSource['shown']
    waits?: boolean
  }
  /**
   * Whether the cards take presses.
   * @default true
   */
  interactive?: boolean
  /**
   * The cards of `source` that the caller loaded and disposes, so the preview draws them in its first frame.
   * @default the preview loads them, and draws nothing until then
   */
  loaded?: LoadedRecipeCards
}>(), { interactive: true })

const { entries, loaded: ready } = useRecipeCards(() => props.source, props.loaded)
// The parts keep their objects while the examples stay the same, because a part with a new object runs its script again.
const parts = computed<BubblePart[]>((previous) => {
  const next = props.source.cards.map(card => ({ id: `example:${card.name}`, kind: recipeCardKind(props.source.id, card.name), ...card.example }))
  return previous && isEqual(previous, next) ? previous : next
})
</script>

<template>
  <div v-if="ready" :class="['flex flex-col gap-2']">
    <ChatBubblePart
      v-for="part in parts"
      :key="part.id"
      :part="part"
      :place="{ partId: part.id }"
      :cards="entries"
      :preview="props.interactive"
    />
  </div>
</template>
