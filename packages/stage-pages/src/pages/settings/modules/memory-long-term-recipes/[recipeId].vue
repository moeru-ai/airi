<script setup lang="ts">
import type { Recipe, RecipeFields, RecipeGrant } from '@proj-airi/stage-ui/stores/recipes'

import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipeSignatures } from '@proj-airi/stage-ui/composables/use-recipe-signatures'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { Alert } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import RecipeAuthorRow from '../components/recipe-author-row.vue'
import RecipeEditor from '../components/recipe-editor.vue'

import { useRecipeApproval } from '../../../../composables/use-recipe-approval'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const recipesStore = useRecipesStore()
const { recipes, decisionTargets, blocked } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()
const approveRecipe = useRecipeApproval()

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const recipe = computed(() => recipes.value.find(item => item.id === recipeId.value))
const block = computed(() => blocked.value.get(recipeId.value))
// A change that waits has no signature of its own. The recipe that it changes has one.
const views = useRecipeSignatures(() => recipe.value && !recipe.value.replaces ? [recipe.value] : [])
const view = computed(() => views.value?.get(recipeId.value))
const signatures = useRecipeSignaturesStore()
const showsAuthor = computed(() => signatures.available && !recipe.value?.replaces)

// The recipes load from IndexedDB, so a page opened by a link waits for them before it says that a recipe is gone.
const loaded = ref(false)
onMounted(async () => {
  await recipesStore.ready()
  loaded.value = true
})

watch(() => loaded.value && !recipe.value && recipes.value.some(item => item.id === route.query.of), (decided) => {
  if (decided)
    void router.replace(`/settings/modules/memory-long-term-recipes/${encodeURIComponent(String(route.query.of))}`)
}, { immediate: true })

/**
 * Approves the stored version. A new version moves into its recipe and leaves no record of its own, so the page goes
 * on with that recipe.
 */
async function approve(shown: RecipeFields) {
  const current = recipe.value
  if (!current)
    return
  if (await approveRecipe(current, shown) === 'accepted' && current.replaces)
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

/** Opens the history of the recipe. The history of a new version is the one of the recipe that it changes. */
async function openHistory(on?: 'change') {
  const id = recipe.value?.replaces ?? recipeId.value
  // A decision on the history page removes the new version. The way back then leads from it to its recipe.
  if (recipe.value?.replaces)
    await router.replace({ query: { of: recipe.value.replaces } })
  void router.push({ path: `/settings/modules/memory-long-term-recipes/${encodeURIComponent(id)}/history`, query: on ? { open: 'waiting' } : {} })
}

function openSignature() {
  void router.push(`/settings/modules/memory-long-term-recipes/${encodeURIComponent(recipeId.value)}/signature`)
}
</script>

<template>
  <RecipeEditor
    v-if="recipe"
    :key="recipe.id"
    :type="recipe.decision ? 'decision' : 'instructions'"
    :recipe="recipe"
    :targets="decisionTargets"
    :blocked="block !== undefined"
    @change="save"
    @approve="approve"
    @reject="reject"
    @history="openHistory"
  >
    <template v-if="block" #notice>
      <Alert tone="danger" :title="t('settings.pages.modules.memory-long-term.recipes.signature.blocked_title')">
        {{ t('settings.pages.modules.memory-long-term.recipes.signature.reason', { reason: block.reason, id: block.caseId }) }}
      </Alert>
    </template>
    <template v-if="showsAuthor" #author>
      <!-- The row keeps its place until the first result, so the fields below it do not move. -->
      <div v-if="!view" :class="['h-14 rounded-xl', 'bg-neutral-100 dark:bg-neutral-800']" aria-hidden="true" />
      <RecipeAuthorRow v-else :recipe="recipe" :view="view" :blocked="block !== undefined" @open="openSignature" />
    </template>
  </RecipeEditor>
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
