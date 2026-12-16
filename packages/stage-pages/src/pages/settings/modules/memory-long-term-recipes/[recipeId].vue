<script setup lang="ts">
import type { Recipe, RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import RecipeEditor from '../components/recipe-editor.vue'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const recipesStore = useRecipesStore()
const { recipes, decisionTargets } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()

const KEY = 'settings.pages.modules.memory-long-term.recipes'

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const recipe = computed(() => recipes.value.find(item => item.id === recipeId.value))
/** Recipes that a decision answer can lead to: one with steps, or another decision. */

// The recipes load from IndexedDB, so a page opened by a link waits for them before it says that a recipe is gone.
const loaded = ref(false)
onMounted(async () => {
  await recipesStore.ready()
  loaded.value = true
})

/**
 * Approves the stored version. A new version moves into its recipe and leaves no record of its own, so the page goes
 * on with that recipe.
 */
async function approve() {
  const current = recipe.value
  if (!current)
    return
  await recipesStore.accept(current.id)
  if (current.replaces)
    void router.replace(`/settings/modules/memory-long-term-recipes/${encodeURIComponent(current.replaces)}`)
}

/**
 * Rejects the proposal or the new version. It goes, and a card in the chat that waits on it ends with the rejection. The
 * page goes on with the recipe that a new version replaced, or back to the list.
 */
async function reject() {
  const current = recipe.value
  if (!current)
    return
  await recipesStore.remove(current.id)
  void router.replace(current.replaces ? `/settings/modules/memory-long-term-recipes/${encodeURIComponent(current.replaces)}` : '/settings/modules/memory-long-term-recipes')
}

/** Saves the edits. The page stays, so the owner can go on with the recipe. */
async function save(fields: RecipeFields & Pick<Recipe, 'keepsSessionMode'>) {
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
    :targets="decisionTargets"
    @save="save"
    @approve="approve"
    @reject="reject"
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
