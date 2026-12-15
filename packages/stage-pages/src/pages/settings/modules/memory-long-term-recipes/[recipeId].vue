<script setup lang="ts">
import type { RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'

import RecipeEditor from '../components/recipe-editor.vue'

const { t } = useI18n()
const route = useRoute()
const recipesStore = useRecipesStore()
const { recipes } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()

const KEY = 'settings.pages.modules.memory-long-term.recipes'

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const recipe = computed(() => recipes.value.find(item => item.id === recipeId.value))
/** Recipes that a decision answer can lead to: one with steps, or another decision. */
const targets = computed(() => recipes.value.filter(item => item.instructions.trim() || item.decision))

// The recipes load from IndexedDB, so a page opened by a link waits for them before it says that a recipe is gone.
const loaded = ref(false)
onMounted(async () => {
  await recipesStore.ready()
  loaded.value = true
})

/** Saves the edits. The page stays, so the owner can go on with the recipe. */
async function save(fields: RecipeFields) {
  await recipesStore.update(recipeId.value, fields)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'updated' })
}
</script>

<template>
  <RecipeEditor
    v-if="recipe"
    :key="recipe.id"
    :type="recipe.decision ? 'decision' : 'instructions'"
    :recipe="recipe"
    :targets="targets"
    @save="save"
  />
  <p v-else-if="loaded" :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
    {{ t(`${KEY}.missing`) }}
  </p>
</template>

<route lang="yaml">
meta:
  layout: settings
  subtitleKey: settings.pages.modules.memory-long-term.recipes.edit_title
  stageTransition:
    name: slide
</route>
