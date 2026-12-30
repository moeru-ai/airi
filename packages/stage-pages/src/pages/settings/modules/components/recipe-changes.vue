<script setup lang="ts">
import type { RecipeContentKey } from '@proj-airi/stage-ui/libs/recipe-content'
import type { DecisionAction, Recipe, RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { commandWordsOf } from '@proj-airi/core-agent'
import { changedKeys } from '@proj-airi/stage-ui/libs/recipe-content'
import { diffArrays } from 'diff'
import { isEqual } from 'es-toolkit'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import TextDiff from './text-diff.vue'

import { useRecipeFieldLabels } from './recipe-field-labels'
import { RECIPE_PERMISSION_ICONS, useRecipePermissionLabels } from './recipe-permissions'

const props = defineProps<{
  before: RecipeFields
  after: RecipeFields
  /** The recipes that an answer of a decision can lead to. */
  recipes: readonly Recipe[]
  /** Names the field also when only one changed. Without it, the page names a single changed field itself. */
  labelled?: boolean
}>()

/** The items of a recipe without the field. */
const NONE: readonly never[] = Object.freeze([])

const { t } = useI18n()
const fieldLabels = useRecipeFieldLabels()
const permissionLabels = useRecipePermissionLabels()

const keys = computed(() => changedKeys(props.before, props.after))

/** The items of both sides in their order. An item that moved shows at its old and at its new place. */
function itemsOf<T>(before: readonly T[] = NONE, after: readonly T[] = NONE) {
  return diffArrays([...before], [...after], { comparator: isEqual }).flatMap(part => part.value.map(item => ({ item, kind: part.added ? 'added' as const : part.removed ? 'removed' as const : 'same' as const })))
}
const keywords = computed(() => itemsOf(commandWordsOf(props.before.keywords), commandWordsOf(props.after.keywords)))
/** The grants of the owner are no content, so only the capability and its purpose compare. */
const declared = (fields: RecipeFields) => fields.permissions?.map(({ kind, purpose }) => ({ kind, purpose }))
const permissions = computed(() => itemsOf(declared(props.before), declared(props.after)))

function actionText(action: DecisionAction | undefined) {
  if (action?.kind === 'stay-quiet')
    return t('settings.pages.modules.memory-long-term.recipes.decision.action.stay_quiet')
  if (action?.kind === 'hint')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.hint')}\n${action.text}`
  if (action?.kind === 'recipe')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.recipe')}\n${props.recipes.find(recipe => recipe.id === action.recipeId)?.name ?? action.recipeId}`
  return t('settings.pages.modules.memory-long-term.recipes.decision.action.reply')
}

/** What the edit page calls the meaning of an answer. */
function answerLabel(type: 'noul' | 'choice', key: string) {
  if (type === 'choice')
    return t('settings.pages.modules.memory-long-term.recipes.decision.option')
  return key === 'true' ? t('settings.pages.modules.memory-long-term.recipes.decision.yes_means') : t('settings.pages.modules.memory-long-term.recipes.decision.no_means')
}

/** The question and its way to answer, and under them each answer with what it does, one per line. */
function decisionText(fields: RecipeFields) {
  if (!fields.decision)
    return ''
  const { question, actions } = fields.decision
  const type = question.type === 'choice' ? t('settings.pages.modules.memory-long-term.recipes.decision.type.choice') : t('settings.pages.modules.memory-long-term.recipes.decision.type.noul')
  const answers = Object.entries(question.criteria).map(([key, meaning]) => `\n${answerLabel(question.type, key)}\n${meaning}\n${actionText(actions[key])}`)
  return [question.instructions, type, ...answers].join('\n')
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
      <dt v-if="labelled || keys.length > 1" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ fieldLabels[key] }}
      </dt>
      <dd :class="['m-0 min-w-0']">
        <div v-if="key === 'keywords'" :class="['flex flex-wrap gap-1.5']">
          <span v-for="{ item, kind } in keywords" :key="`${kind}:${item}`" :class="['rounded-md px-2 py-1 text-xs', ITEM_CLASSES[kind]]">{{ item }}</span>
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
        <TextDiff v-else :before="textOf(key, before)" :after="textOf(key, after)" :code="key === 'module' || key === 'cards'" />
      </dd>
    </div>
  </dl>
</template>
