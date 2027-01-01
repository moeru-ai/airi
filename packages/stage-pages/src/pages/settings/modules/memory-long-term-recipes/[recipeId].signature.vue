<script setup lang="ts">
import { useRecipeSignatures } from '@proj-airi/stage-ui/composables/use-recipe-signatures'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'

import RecipeSignatureCard from '../components/recipe-signature-card.vue'

import { recipeDrafts } from '../components/recipe-drafts'

const { t } = useI18n()
const route = useRoute()
const recipesStore = useRecipesStore()
const { recipes, blocked } = storeToRefs(recipesStore)

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const recipe = computed(() => recipes.value.find(item => item.id === recipeId.value))
const views = useRecipeSignatures(() => recipe.value ? [recipe.value] : [])
const view = computed(() => views.value?.get(recipeId.value))
/** The edit page keeps its unsaved fields when this page opens. Only the edit page changes them. */
const dirty = recipeDrafts.has(recipeId.value)

// The recipes load from IndexedDB, so a page opened by a link waits for them before it says that a recipe is gone.
const loaded = ref(false)
onMounted(async () => {
  await recipesStore.ready()
  loaded.value = true
})
</script>

<template>
  <div :class="['pb-8']">
    <RecipeSignatureCard v-if="recipe && view" :key="recipe.id" :recipe="recipe" :view="view" :block="blocked.get(recipe.id)" :dirty="dirty" />
    <p v-else-if="loaded && !recipe" :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.memory-long-term.recipes.missing') }}
    </p>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.signature.title
  stageTransition:
    name: slide
</route>
