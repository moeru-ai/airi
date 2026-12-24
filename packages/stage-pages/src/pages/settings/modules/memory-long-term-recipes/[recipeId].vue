<script setup lang="ts">
import type { Recipe, RecipeFields, RecipeGrant } from '@proj-airi/stage-ui/stores/recipes'

import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'

import RecipeEditor from '../components/recipe-editor.vue'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const recipesStore = useRecipesStore()
const { recipes, decisionTargets } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()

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
async function approve(shown: RecipeFields) {
  const current = recipe.value
  if (!current)
    return
  // The editor gives the version that its form shows, and the store saves nothing when the record differs from it.
  const result = await recipesStore.accept(current.id, shown)
  if (result === 'stale') {
    toast.error(t('settings.pages.modules.memory-long-term.recipes.approve_stale', { name: current.name }))
    return
  }
  if (result === 'name-taken') {
    toast.error(t('settings.pages.modules.memory-long-term.recipes.approve_name_taken', { name: shown.name }))
    return
  }
  if (result === 'accepted' && current.replaces)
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

/**
 * Saves the fields that the owner changed, with the code that the form shows. The page stays, so the owner can go on
 * with the recipe. The editor reads the result.
 */
async function save(fields: Partial<Omit<RecipeFields, 'permissions'>> & Pick<Recipe, 'keepsSessionMode'>, shownModule: string | undefined, grants: readonly RecipeGrant[]) {
  const result = await recipesStore.update(recipeId.value, fields, shownModule, grants)
  // Only a save that wrote counts: a recipe that is gone and a name that another recipe has write nothing.
  if (result === 'saved' || result === 'lanes-left')
    trackMemoryItemManaged({ item_type: 'recipe', action: 'updated' })
  return result
}
</script>

<template>
  <RecipeEditor
    v-if="recipe"
    :key="recipe.id"
    :type="recipe.decision ? 'decision' : 'instructions'"
    :recipe="recipe"
    :targets="decisionTargets"
    @change="save"
    @approve="approve"
    @reject="reject"
  />
  <p v-else-if="loaded" :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
    {{ t('settings.pages.modules.memory-long-term.recipes.missing') }}
  </p>
</template>

<route lang="yaml">
meta:
  layout: settings
  subtitleKey: settings.pages.modules.memory-long-term.recipes.edit_title
  stageTransition:
    name: slide
</route>
