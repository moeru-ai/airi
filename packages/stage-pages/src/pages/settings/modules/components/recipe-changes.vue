<script setup lang="ts">
import type { RecipeContentKey } from '@proj-airi/stage-ui/libs/recipe-content'
import type { DecisionAction, Recipe, RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { commandWordsOf } from '@proj-airi/core-agent'
import { changedKeys } from '@proj-airi/stage-ui/libs/recipe-content'
import { isEqual } from 'es-toolkit'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import TextDiff from './text-diff.vue'

import { useRecipeFieldLabels } from './recipe-field-labels'
import { RECIPE_PERMISSION_ICONS, useRecipePermissionLabels } from './recipe-permissions'

const props = defineProps<{
  /** Without it, `after` shows as it is. */
  before?: RecipeFields
  after: RecipeFields
  /** The recipes that an answer of a decision can lead to. */
  recipes: readonly Recipe[]
}>()

const { t } = useI18n()
const fieldLabels = useRecipeFieldLabels()
const permissionLabels = useRecipePermissionLabels()

/** An empty content, so a comparison with it finds the fields that a recipe has. */
const NOTHING: RecipeFields = Object.freeze({ name: '', description: '', instructions: '', keywords: [] })
const keys = computed(() => changedKeys(props.before ?? NOTHING, props.after))

/** The items of both sides, the removed ones first. */
function itemsOf<T>(before: readonly T[] | undefined, after: readonly T[] | undefined) {
  const has = (list: readonly T[] | undefined, item: T) => list?.some(entry => isEqual(entry, item)) ?? false
  return [
    ...(before?.filter(item => !has(after, item)).map(item => ({ item, kind: 'removed' as const })) ?? []),
    ...(after?.map(item => ({ item, kind: before && !has(before, item) ? 'added' as const : 'same' as const })) ?? []),
  ]
}
const keywords = computed(() => itemsOf(props.before && commandWordsOf(props.before.keywords), commandWordsOf(props.after.keywords)))
/** The grants of the owner are no content, so only the capability and its purpose compare. */
const declared = (fields: RecipeFields | undefined) => fields?.permissions?.map(({ kind, purpose }) => ({ kind, purpose }))
const permissions = computed(() => itemsOf(props.before && (declared(props.before) ?? []), declared(props.after)))

function actionText(action: DecisionAction | undefined) {
  if (action?.kind === 'stay-quiet')
    return t('settings.pages.modules.memory-long-term.recipes.decision.action.stay_quiet')
  if (action?.kind === 'hint')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.hint')}\n${action.text}`
  if (action?.kind === 'recipe')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.recipe')}\n${props.recipes.find(recipe => recipe.id === action.recipeId)?.name ?? action.recipeId}`
  return t('settings.pages.modules.memory-long-term.recipes.decision.action.reply')
}

/** The question, and under it each answer with what it does, one per line. */
function decisionText(fields: RecipeFields) {
  if (!fields.decision)
    return ''
  const { question, actions } = fields.decision
  return [question.instructions, ...Object.entries(question.criteria).map(([key, meaning]) => `\n${meaning}\n${actionText(actions[key])}`)].join('\n')
}

/** A field that shows as text. Code and JSON show in the font of the code. */
function textOf(key: RecipeContentKey, fields: RecipeFields) {
  switch (key) {
    case 'decision': return decisionText(fields)
    case 'cards': return fields.cards?.length ? JSON.stringify(fields.cards, null, 2) : ''
    case 'background': return fields.background ? t('settings.pages.modules.memory-long-term.recipes.history.on') : t('settings.pages.modules.memory-long-term.recipes.history.off')
    case 'name':
    case 'description':
    case 'instructions':
    case 'module': return fields[key] ?? ''
    default: return ''
  }
}

const ITEM_CLASSES = {
  same: 'bg-neutral-100 text-neutral-500 dark:bg-neutral-900/60 dark:text-neutral-400',
  added: 'bg-primary-500/12 text-neutral-800 dark:bg-primary-400/20 dark:text-neutral-100',
  removed: 'line-through bg-neutral-200 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400',
}
</script>

<template>
  <dl :class="['m-0 flex flex-col gap-3']">
    <div v-for="key in keys" :key="key" :class="['min-w-0 flex flex-col gap-1.5']">
      <!-- The row of the entry names its one changed field already. -->
      <dt v-if="keys.length > 1" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ fieldLabels[key] }}
      </dt>
      <dd :class="['m-0 min-w-0']">
        <div v-if="key === 'keywords'" :class="['flex flex-wrap gap-1.5']">
          <span v-for="{ item, kind } in keywords" :key="item" :class="['rounded-md px-2 py-1 text-xs', ITEM_CLASSES[kind]]">{{ item }}</span>
        </div>
        <div v-else-if="key === 'permissions'" :class="['flex flex-col gap-1.5']">
          <div v-for="{ item, kind } in permissions" :key="`${kind}:${item.kind}`" :class="['flex items-start gap-2.5', 'rounded-lg px-3 py-2', 'text-sm', ITEM_CLASSES[kind]]">
            <span :class="[RECIPE_PERMISSION_ICONS[item.kind], 'mt-0.5 shrink-0 text-base']" aria-hidden="true" />
            <span :class="['min-w-0 flex flex-col']">
              <span :class="['font-medium']">{{ permissionLabels[item.kind] }}</span>
              <span :class="['text-xs']">{{ item.purpose }}</span>
            </span>
          </div>
        </div>
        <TextDiff v-else :before="before && textOf(key, before)" :after="textOf(key, after)" :code="key === 'module' || key === 'cards'" />
      </dd>
    </div>
  </dl>
</template>
