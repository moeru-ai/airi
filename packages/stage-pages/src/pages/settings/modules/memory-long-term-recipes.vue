<script setup lang="ts">
import type { BubblePart } from '@proj-airi/stage-ui/libs/bubble-cards'
import type { Recipe, RecipeFields } from '@proj-airi/stage-ui/stores/recipes'

import { MODEL_DECIDES_STEPS } from '@proj-airi/core-agent'
import { ChatBubblePart, ChatRecipeCardsPreview, WIP } from '@proj-airi/stage-ui/components'
import { useDownload } from '@proj-airi/stage-ui/composables/download'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { readRecipeFile, recipeFileNameOf, recipeFileOf } from '@proj-airi/stage-ui/libs/recipe-file'
import { useStickersStore } from '@proj-airi/stage-ui/stores/modules/stickers'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { useToolCardsStore } from '@proj-airi/stage-ui/stores/tool-cards'
import { REPLY_CARD_FREQUENCIES } from '@proj-airi/stage-ui/tools/draw-card'
import { SKILL_ICONS } from '@proj-airi/stage-ui/tools/icons'
import { Button, Checkbox, FieldCheckbox, FieldSelect, GhostButton, SelectTab } from '@proj-airi/ui'
import { useFileDialog } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { toast } from 'vue-sonner'

import RecipeEditor from './components/recipe-editor.vue'

import { BUILTIN_RECIPES, recipeSearchKey } from './memory-long-term-recipes.search'

/** Recipe types that the owner can write. */
type RecipeType = 'instructions' | 'decision'
/** Conversation recipes work inside a reply. Auto-run recipes are still in development, so their tab shows a banner. */
type RecipeTab = 'conversation' | 'auto-run'

const { t } = useI18n()
const recipesStore = useRecipesStore()
const { trackMemoryItemManaged, trackSettingsChanged } = useAnalytics()
const { recipes, proposalsEnabled } = storeToRefs(recipesStore)
const toolCards = useToolCardsStore()
const { replyCardsEnabled, replyCardFrequency, askQuestionsEnabled } = storeToRefs(toolCards)
const stickers = useStickersStore()

const KEY = 'settings.pages.modules.memory-long-term.recipes'
const addableTypes: RecipeType[] = ['instructions', 'decision']
const KEYWORDS_SHOWN = 3

const TYPE_ICONS: Record<RecipeType, string> = SKILL_ICONS

watch(replyCardFrequency, (newValue, previousValue) => {
  if (previousValue === undefined || newValue === previousValue)
    return
  trackSettingsChanged({
    setting_name: 'reply_card_frequency',
    previous_value: previousValue,
    new_value: newValue,
    source: 'settings',
  })
})

const frequencyOptions = computed(() => REPLY_CARD_FREQUENCIES.map(value => ({ value, label: t(`${KEY}.builtin.reply-cards.frequency-options.${value}`) })))

/** The examples of the built-in recipes, drawn as the chat draws them, in the language of the owner. */
const examples = computed(() => {
  const body = t(`${KEY}.builtin.examples.card-body`)
  // The program writes each text as a JSON string, so a quote in a translation stays inside its value.
  const program = `root = Card([Headline(${JSON.stringify(t(`${KEY}.builtin.examples.card-headline`))}), Text(${JSON.stringify(body)})], ${JSON.stringify(t(`${KEY}.builtin.examples.card-title`))}, "heart")`
  const question = t(`${KEY}.builtin.examples.question`)
  const sticker = stickers.entries[0]?.assetId
  const card: BubblePart = { id: 'example', kind: 'card', data: { program, text: body }, text: body }
  const choices: BubblePart = {
    id: 'example',
    kind: 'choices',
    data: { questions: [{ header: t(`${KEY}.builtin.examples.question-header`), question, options: [1, 2, 3].map(index => ({ label: t(`${KEY}.builtin.examples.option-${index}`) })) }] },
    text: question,
  }
  const stickerPart: BubblePart | undefined = sticker ? { id: 'example', kind: 'sticker', data: { stickerId: sticker }, text: sticker } : undefined
  return { card, choices, sticker: stickerPart }
})

const BUILTIN_ICONS: Record<typeof BUILTIN_RECIPES[number]['id'], string> = {
  'builtin:reply-cards': 'i-mingcute:layout-4-line',
  'builtin:questions': 'i-mingcute:question-line',
  'builtin:stickers': 'i-mingcute:sticker-line',
}

function exampleOf(id: typeof BUILTIN_RECIPES[number]['id']): BubblePart | undefined {
  if (id === 'builtin:reply-cards')
    return examples.value.card
  if (id === 'builtin:questions')
    return examples.value.choices
  return examples.value.sticker
}

const tab = ref<RecipeTab>('conversation')
const isAutoRunTab = computed(() => tab.value === 'auto-run')
/** Recipes that a decision answer can lead to: one with steps, or another decision. */
const targets = computed(() => recipes.value.filter(recipe => recipe.instructions.trim() || recipe.decision))
const tabOptions = computed(() => [
  { label: `${t(`${KEY}.tabs.conversation`)} · ${BUILTIN_RECIPES.length + recipes.value.length}`, value: 'conversation' as const, icon: 'i-mingcute:chat-3-line' },
  { label: t(`${KEY}.tabs.auto_run`), value: 'auto-run' as const, icon: 'i-mingcute:alarm-1-line' },
])

// One form is open at a time: the type picker, a new recipe, or one recipe in edit.
const adding = ref<RecipeType | 'choosing' | undefined>()
const editingId = ref<string>()

function closeForms() {
  adding.value = undefined
  editingId.value = undefined
}

function selectTab(value: RecipeTab) {
  tab.value = value
  closeForms()
}

function startAdding() {
  editingId.value = undefined
  adding.value = 'choosing'
}

function startEditing(id: string) {
  adding.value = undefined
  editingId.value = id
}

function typeOf(recipe: Recipe): RecipeType {
  return recipe.decision ? 'decision' : 'instructions'
}

function descriptionOf(recipe: Recipe) {
  return recipe.description || recipe.decision?.question.instructions || ''
}

/** One line of facts: type, source, and what the recipe can do. */
function metaOf(recipe: Recipe) {
  // A recipe whose runs the model decides has preset instructions, so its grants say what it is instead of a style.
  const style = recipe.instructions === MODEL_DECIDES_STEPS ? [] : [t(`${KEY}.styles.${typeOf(recipe)}`)]
  return [...style, t(`${KEY}.sources.${recipe.source}`), ...grantsOf(recipe)].join(' · ')
}

/** What an approval lets the recipe do: run in the background, and what invokes it. */
function grantsOf(recipe: Recipe) {
  const parts: string[] = []
  if (recipe.background)
    parts.push(t(`${KEY}.background.tag`))
  if (recipe.instructions === MODEL_DECIDES_STEPS)
    parts.push(t(`${KEY}.model_flow`))
  if (recipe.keywords.length) {
    const extra = recipe.keywords.length - KEYWORDS_SHOWN
    parts.push(t(`${KEY}.keywords_summary`, { words: recipe.keywords.slice(0, KEYWORDS_SHOWN).join(', ') }) + (extra > 0 ? ` +${extra}` : ''))
  }
  return parts
}

async function addRecipe(fields: RecipeFields) {
  await recipesStore.add({ ...fields, enabled: true })
  trackMemoryItemManaged({ item_type: 'recipe', action: 'added' })
  closeForms()
}

async function saveRecipe(id: string, fields: RecipeFields) {
  await recipesStore.update(id, fields)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'updated' })
  closeForms()
}

async function removeRecipe(id: string) {
  await recipesStore.remove(id)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'deleted' })
  closeForms()
}

// A recipe file carries what a recipe does. It comes in unapproved and off, like a proposal of the character.
const recipeFiles = useFileDialog({ accept: '.json,application/json', multiple: false, reset: true })
recipeFiles.onChange(async (files) => {
  const file = files?.[0]
  if (!file)
    return
  const recipe = readRecipeFile(await file.text(), new Set(recipes.value.map(item => item.id)))
  if (!recipe) {
    toast.error(t(`${KEY}.import_invalid`))
    return
  }
  await recipesStore.importRecipe(recipe)
  toast.success(t(`${KEY}.import_done`, { name: recipe.name }))
})

function exportRecipe(recipe: Recipe) {
  useDownload(new Blob([recipeFileOf(recipe)], { type: 'application/json' }), recipeFileNameOf(recipe.name)).download()
}

async function toggleRecipeEnabled(id: string, value: boolean) {
  await recipesStore.setEnabled(id, value)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'toggled' })
}
</script>

<template>
  <div :class="['flex flex-col', 'gap-4']">
    <SelectTab :model-value="tab" :options="tabOptions" size="sm" @update:model-value="selectTab" />

    <template v-if="isAutoRunTab">
      <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
        {{ t(`${KEY}.tabs.auto_run_description`) }}
      </p>
      <WIP />
    </template>

    <template v-else>
      <FieldCheckbox
        v-model="proposalsEnabled"
        :label="t(`${KEY}.proposals.label`)"
        :description="t(`${KEY}.proposals.description`)"
      />

      <div :class="['flex flex-wrap items-start justify-between', 'gap-3']">
        <p :class="['min-w-0 flex-1', 'text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t(`${KEY}.tabs.conversation_description`) }}
        </p>
        <!-- The hover outline grows 4px past the buttons, so they keep that space inside the page edge. -->
        <div v-if="!adding" :class="['m-1 flex flex-wrap gap-2']">
          <Button size="sm" icon="i-mingcute:file-import-line" :label="t(`${KEY}.import_button`)" @click="recipeFiles.open()" />
          <Button size="sm" variant="primary" icon="i-mingcute:add-circle-line" :label="t(`${KEY}.add_button`)" @click="startAdding" />
        </div>
      </div>

      <!-- Add flow: choose a type, then fill in its fields. -->
      <section v-if="adding === 'choosing'" :class="['flex flex-col', 'gap-3', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
        <span :class="['text-sm font-medium']">{{ t(`${KEY}.types.title`) }}</span>
        <div :class="['grid grid-cols-1 sm:grid-cols-2', 'gap-3']">
          <button
            v-for="type in addableTypes"
            :key="type"
            type="button"
            :class="[
              'flex items-start', 'gap-3', 'text-left',
              'rounded-xl', 'p-3',
              'bg-white dark:bg-neutral-900/60',
              'border-2 border-transparent', 'transition-colors duration-200',
              'hover:border-primary-300 dark:hover:border-primary-500/60',
              'outline-none focus-visible:border-primary-400',
            ]"
            @click="adding = type"
          >
            <span :class="[TYPE_ICONS[type], 'shrink-0 text-xl', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
            <span :class="['flex flex-col', 'gap-0.5']">
              <span :class="['text-sm font-medium']">{{ t(`${KEY}.types.${type}.title`) }}</span>
              <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ t(`${KEY}.types.${type}.description`) }}</span>
            </span>
          </button>
        </div>
        <div :class="['flex justify-end']">
          <Button size="sm" :label="t(`${KEY}.cancel`)" @click="closeForms" />
        </div>
      </section>

      <section v-else-if="adding" :class="['flex flex-col', 'gap-4', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
        <span :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
          <span :class="[TYPE_ICONS[adding], 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          {{ t(`${KEY}.types.${adding}.title`) }}
        </span>
        <RecipeEditor :type="adding" :targets="targets" @save="addRecipe" @cancel="closeForms" />
      </section>

      <ul :class="['flex flex-col', 'gap-2']">
        <!-- The built-in recipes. Each one draws an example of its card, as the chat draws it. -->
        <li
          v-for="builtin in BUILTIN_RECIPES"
          :key="builtin.id"
          :data-settings-search="recipeSearchKey(builtin.id)"
          :class="['flex flex-col', 'gap-3', 'rounded-xl', 'px-4 py-3', 'bg-neutral-50 dark:bg-neutral-800/60']"
        >
          <div :class="['flex items-center', 'gap-3']">
            <span
              :class="['size-9 shrink-0', 'rounded-lg', 'flex items-center justify-center', 'bg-primary-100 text-primary-600 dark:bg-primary-900/50 dark:text-primary-300']"
              aria-hidden="true"
            >
              <span :class="[BUILTIN_ICONS[builtin.id], 'text-lg']" />
            </span>
            <div :class="['min-w-0 flex-1', 'flex flex-col']">
              <span :class="['truncate', 'text-sm font-medium']">{{ t(builtin.titleKey) }}</span>
              <span :class="['truncate', 'text-xs', 'text-neutral-400 dark:text-neutral-500']">{{ t(`${KEY}.builtin.source`) }}</span>
              <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ t(builtin.descriptionKey) }}</span>
            </div>
            <Checkbox
              v-if="builtin.id === 'builtin:reply-cards'"
              v-model="replyCardsEnabled"
              :aria-label="t(`${KEY}.enabled`, { name: t(builtin.titleKey) })"
            />
            <Checkbox
              v-else-if="builtin.id === 'builtin:questions'"
              v-model="askQuestionsEnabled"
              :aria-label="t(`${KEY}.enabled`, { name: t(builtin.titleKey) })"
            />
            <RouterLink
              v-else
              to="/settings/modules/stickers"
              :class="[
                'shrink-0 flex items-center gap-0.5 rounded-lg px-2 py-1 text-xs outline-none',
                'text-neutral-500 transition-colors duration-150 hover:bg-neutral-200/70 hover:text-neutral-800',
                'dark:text-neutral-400 dark:hover:bg-neutral-700/60 dark:hover:text-neutral-100',
                'focus-visible:ring-2 focus-visible:ring-primary-400/60',
              ]"
            >
              {{ t(`${KEY}.builtin.stickers.library`) }}
              <span :class="['i-mingcute:right-line', 'text-sm']" aria-hidden="true" />
            </RouterLink>
          </div>
          <div v-if="builtin.id === 'builtin:reply-cards'" :class="['rounded-xl', 'bg-white dark:bg-neutral-900/60', 'px-4 py-3']">
            <FieldSelect
              v-model="replyCardFrequency"
              :disabled="!replyCardsEnabled"
              :label="t(`${KEY}.builtin.reply-cards.frequency`)"
              :description="t(`${KEY}.builtin.reply-cards.frequency-description`)"
              :options="frequencyOptions"
            />
          </div>
          <ChatBubblePart v-if="exampleOf(builtin.id)" :part="exampleOf(builtin.id)!" :place="{ partId: 'example' }" />
        </li>

        <li
          v-for="recipe in recipes"
          :key="recipe.id"
          :data-settings-search="recipeSearchKey(recipe.id)"
          :class="[
            'flex flex-col', 'gap-3',
            'rounded-xl', 'px-4 py-3',
            'bg-neutral-50 dark:bg-neutral-800/60',
            'border-2', editingId === recipe.id ? 'border-primary-300 dark:border-primary-500/60' : 'border-transparent',
            'transition-colors duration-200',
          ]"
        >
          <div :class="['flex items-center', 'gap-3']">
            <span
              :class="[
                'size-9 shrink-0', 'rounded-lg', 'flex items-center justify-center',
                'bg-primary-100 text-primary-600 dark:bg-primary-900/50 dark:text-primary-300',
              ]"
              aria-hidden="true"
            >
              <span :class="[TYPE_ICONS[typeOf(recipe)], 'text-lg']" />
            </span>
            <div :class="['min-w-0 flex-1', 'flex flex-col']">
              <span :class="['truncate', 'text-sm font-medium']">{{ recipe.name }}</span>
              <span :class="['truncate', 'text-xs', 'text-neutral-400 dark:text-neutral-500']">{{ metaOf(recipe) }}</span>
              <span v-if="descriptionOf(recipe)" :class="['truncate', 'text-xs', 'text-neutral-500 dark:text-neutral-400']" :title="descriptionOf(recipe)">
                {{ descriptionOf(recipe) }}
              </span>
            </div>
            <template v-if="editingId !== recipe.id">
              <GhostButton size="sm" icon="i-mingcute:file-export-line" :aria-label="t(`${KEY}.export`)" :title="t(`${KEY}.export`)" @click="exportRecipe(recipe)" />
              <GhostButton size="sm" icon="i-mingcute:edit-2-line" :aria-label="t(`${KEY}.edit`)" :title="t(`${KEY}.edit`)" @click="startEditing(recipe.id)" />
              <GhostButton size="sm" icon="i-mingcute:delete-2-line" :aria-label="t(`${KEY}.remove`)" :title="t(`${KEY}.remove`)" @click="removeRecipe(recipe.id)" />
            </template>
            <Checkbox
              :model-value="recipe.enabled"
              :disabled="!recipe.approved"
              :aria-label="t(`${KEY}.enabled`, { name: recipe.name })"
              @update:model-value="value => toggleRecipeEnabled(recipe.id, value)"
            />
          </div>

          <div v-if="!recipe.approved" :class="['flex flex-wrap items-center', 'gap-3', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
            <span :class="['i-mingcute:shield-shape-line', 'shrink-0 text-base']" aria-hidden="true" />
            <span :class="['min-w-0 flex-1', 'flex flex-col', 'gap-0.5']">
              <span>{{ t(`${KEY}.pending`) }}</span>
              <span v-if="grantsOf(recipe).length">{{ t(`${KEY}.grants`, { what: grantsOf(recipe).join(' · ') }) }}</span>
            </span>
            <Button size="sm" variant="primary" :label="t(`${KEY}.approve`)" @click="recipesStore.approve(recipe.id)" />
          </div>

          <!-- The cards of the recipe draw their examples. A proposal that waits for approval can be tried, as in the chat. -->
          <ChatRecipeCardsPreview
            v-if="recipe.cards?.length && editingId !== recipe.id"
            :source="{ id: recipe.id, module: recipe.module, cards: recipe.cards }"
            :interactive="!recipe.approved"
          />

          <div v-if="editingId === recipe.id" :class="['rounded-xl', 'bg-white dark:bg-neutral-900/60', 'p-4']">
            <RecipeEditor
              :type="typeOf(recipe)"
              :recipe="recipe"
              :targets="targets"
              @save="fields => saveRecipe(recipe.id, fields)"
              @cancel="closeForms"
            />
          </div>
        </li>
      </ul>
    </template>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.title
  subtitleKey: settings.pages.memory.title
  stageTransition:
    name: slide
</route>
