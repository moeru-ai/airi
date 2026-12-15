<script setup lang="ts">
import type { RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import RecipeEditor from '../components/recipe-editor.vue'

const route = useRoute()
const router = useRouter()
const recipesStore = useRecipesStore()
const { recipes } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()

/** The type that the owner chose on the Recipes page. Instructions are the default. */
const type = computed(() => route.query.type === 'decision' ? 'decision' : 'instructions')
/** Recipes that a decision answer can lead to: one with steps, or another decision. */
const targets = computed(() => recipes.value.filter(item => item.instructions.trim() || item.decision))

function backToRecipes() {
  void router.replace('/settings/modules/memory-long-term-recipes')
}

async function add(fields: RecipeFields) {
  await recipesStore.add({ ...fields, enabled: true })
  trackMemoryItemManaged({ item_type: 'recipe', action: 'added' })
  backToRecipes()
}
</script>

<template>
  <RecipeEditor :key="type" :type="type" :targets="targets" @save="add" @discard="backToRecipes" />
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.new_title
  subtitleKey: settings.pages.modules.memory-long-term.recipes.title
  stageTransition:
    name: slide
</route>
