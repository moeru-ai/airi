<script setup lang="ts">
import type { RecipeCard } from '../../../../stores/recipes'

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
  }
  /**
   * Whether the cards take presses.
   * @default true
   */
  interactive?: boolean
}>(), { interactive: true })

const entries = useRecipeCards(() => props.source)
const parts = computed(() => props.source.cards.map(card => ({ id: `example:${card.name}`, kind: recipeCardKind(props.source.id, card.name), ...card.example })))
</script>

<template>
  <div :class="['flex flex-col gap-2']">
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
