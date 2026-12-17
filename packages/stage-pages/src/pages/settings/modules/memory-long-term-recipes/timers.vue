<script setup lang="ts">
import { CardTimerList } from '@proj-airi/stage-ui/components'
import { useCardRuntimeStore } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { Checkbox } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const KEY = 'settings.pages.modules.memory-long-term.recipes.timers'

const { t } = useI18n()
const runtime = useCardRuntimeStore()
const recipesStore = useRecipesStore()
const { timers } = storeToRefs(runtime)
const { recipes } = storeToRefs(recipesStore)

/** The approved recipes that declare repeating timers, each with its purpose and whether it asks no more. */
const timerRecipes = computed(() => recipes.value.flatMap((recipe) => {
  const permission = recipe.approved ? recipe.permissions?.find(entry => entry.kind === 'timers') : undefined
  return permission ? [{ id: recipe.id, name: recipe.name, purpose: permission.purpose, allowed: Boolean(permission.allowed) }] : []
}))

/** The switch acts at once here, because this page has no Save. The edit page of the recipe shows the same switch. */
function setAllowed(recipeId: string, allowed: boolean) {
  void recipesStore.setPermissionAllowed(recipeId, 'timers', allowed)
}
</script>

<template>
  <div :class="['flex flex-col', 'gap-6']">
    <section :class="['flex flex-col', 'gap-2']">
      <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
        {{ t(`${KEY}.description`) }}
      </p>
      <CardTimerList :timers="timers" />
    </section>

    <section v-if="timerRecipes.length" :class="['flex flex-col', 'gap-2']">
      <div>
        <h2 :class="['text-sm font-medium']">
          {{ t(`${KEY}.always.title`) }}
        </h2>
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t(`${KEY}.always.description`) }}
        </p>
      </div>
      <div :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-1.5']">
        <div v-for="recipe in timerRecipes" :key="recipe.id" :class="['flex items-center', 'gap-3', 'px-2 py-1.5']">
          <div :class="['min-w-0 flex-1']">
            <div :class="['text-sm font-medium']">
              {{ recipe.name }}
            </div>
            <div :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ recipe.purpose }}
            </div>
          </div>
          <Checkbox
            :model-value="recipe.allowed"
            :aria-label="t(`${KEY}.always.label`, { name: recipe.name })"
            @update:model-value="setAllowed(recipe.id, $event)"
          />
        </div>
      </div>
    </section>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.timers.title
  subtitleKey: settings.pages.modules.memory-long-term.recipes.title
  stageTransition:
    name: slide
</route>
