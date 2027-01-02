<script setup lang="ts">
import { useRecipeSignatures } from '@proj-airi/stage-ui/composables/use-recipe-signatures'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { Alert, Button, Skeleton } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import RecipeSignatureCard from '../components/recipe-signature-card.vue'

import { recipeDrafts } from '../components/recipe-drafts'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const flags = useFeatureFlagsStore()
const { availability, signedIn, lookUps } = storeToRefs(useRecipeSignaturesStore())
const reducedMotion = usePreferredReducedMotion()
const skeletonAnimation = computed(() => reducedMotion.value === 'reduce' ? 'none' : 'pulse')
const recipesStore = useRecipesStore()
const { recipes, blocked } = storeToRefs(recipesStore)

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const recipe = computed(() => recipes.value.find(item => item.id === recipeId.value))
const views = useRecipeSignatures(() => recipe.value ? [recipe.value] : [])
const view = computed(() => views.value?.get(recipeId.value))
/** What the card of a changed recipe offers depends on its author, so the card waits for the answer of Cloud or its failure. */
const identifying = computed(() => signedIn.value && view.value?.standing === 'changed' && view.value.release !== undefined && !lookUps.value.has(view.value.release.author.id))
/** The edit page keeps its unsaved fields when this page opens. Only the edit page changes them. */
const dirty = recipeDrafts.has(recipeId.value)

// The recipes load from IndexedDB, so a page opened by a link waits for them before it says that a recipe is gone.
const loaded = ref(false)
onMounted(async () => {
  await recipesStore.ready()
  loaded.value = true
})

// Without the feature, this page has nothing to show. A link or a reload can still open it.
watch(availability, (now) => {
  if (now === 'off')
    void router.replace(`/settings/modules/memory-long-term-recipes/${encodeURIComponent(recipeId.value)}`)
}, { immediate: true, flush: 'post' })
</script>

<template>
  <div :class="['pb-8']">
    <RecipeSignatureCard v-if="recipe && view && !identifying" :key="recipe.id" :recipe="recipe" :view="view" :block="blocked.get(recipe.id)" :dirty="dirty" />
    <p v-else-if="loaded && !recipe" :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.memory-long-term.recipes.missing') }}
    </p>
    <Alert v-else-if="availability === 'failed'" tone="danger">
      {{ t('settings.pages.modules.memory-long-term.recipes.signature.load_failed') }}
      <template #actions>
        <Button size="sm" icon="i-mingcute:refresh-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.signature.retry')" @click="flags.refresh()" />
      </template>
    </Alert>
    <!-- The bars have the places of the verdict and of the person in the head of the card. -->
    <div v-else-if="availability === 'loading' || identifying" :class="['flex flex-col gap-7 rounded-2xl p-5', 'bg-neutral-100 dark:bg-neutral-900']" aria-busy="true">
      <div :class="['flex flex-col gap-2']">
        <Skeleton :animation="skeletonAnimation" :class="['h-10 w-36 rounded-lg']" />
        <Skeleton :animation="skeletonAnimation" :class="['my-1 h-4 w-56 rounded']" />
      </div>
      <div :class="['flex items-center gap-3']">
        <Skeleton :animation="skeletonAnimation" :class="['size-10 shrink-0 rounded-full']" />
        <Skeleton :animation="skeletonAnimation" :class="['h-4 w-32 rounded']" />
      </div>
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.signature.title
  stageTransition:
    name: slide
</route>
