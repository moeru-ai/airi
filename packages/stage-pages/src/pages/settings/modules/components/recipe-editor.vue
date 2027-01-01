<script setup lang="ts">
import type { RecipeHostLane } from '@proj-airi/core-agent'
import type { CardStorageDeclaration } from '@proj-airi/stage-ui/libs/bubble-cards/script'
import type { RecipeContentKey } from '@proj-airi/stage-ui/libs/recipe-content'
import type { CardTimerView } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import type { DecisionAction, Recipe, RecipeAddResult, RecipeEditResult, RecipeFields, RecipeGrant } from '@proj-airi/stage-ui/stores/recipes'

import type { AnswerRow, RecipeForm } from './recipe-drafts'

import { bareCommandWordOf, commandWordsOf } from '@proj-airi/core-agent'
import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'
import { HOST_LANES } from '@proj-airi/stage-shared/terminal-approval'
import { CardTimerList, ChatRecipeCardsPreview } from '@proj-airi/stage-ui/components'
import { CARD_HELD_KINDS } from '@proj-airi/stage-ui/libs/bubble-cards/card-ledger'
import { readsStorage } from '@proj-airi/stage-ui/libs/bubble-cards/card-storage'
import { storageOf } from '@proj-airi/stage-ui/libs/bubble-cards/recipe-card-check'
import { formatBytes } from '@proj-airi/stage-ui/libs/inference'
import { recipeContentOf, recipeWithName } from '@proj-airi/stage-ui/libs/recipe-content'
import { timerRepeats, useCardRuntimeStore } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { useRecipeStorageStore } from '@proj-airi/stage-ui/stores/recipe-storage'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { Button, Checkbox, FieldCheckbox, FieldInput, FieldSelect, FieldTextArea, FieldValues, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { refDebounced, usePreferredReducedMotion } from '@vueuse/core'
import { intlFormatDistance } from 'date-fns'
import { cloneDeep, isEqual } from 'es-toolkit'
import { computed, onBeforeUnmount, reactive, ref, shallowRef, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import RecipeLocalSteps from './recipe-local-steps.vue'

import { recipeDrafts as drafts } from './recipe-drafts'
import { RECIPE_PERMISSION_ICONS, useRecipePermissionLabels } from './recipe-permissions'

/** The fields of what a recipe does that a save changes, with the session lanes. The switches go apart (see `grantsOf`). */
type RecipeChanges = Partial<Omit<RecipeFields, 'permissions'>> & Pick<Recipe, 'keepsSessionMode'>

const props = defineProps<{
  type: 'instructions' | 'decision'
  /** The recipe to edit. Without it, the form starts empty and adds a new recipe. */
  recipe?: Recipe
  /** Recipes that an answer can point to. */
  targets: readonly Recipe[]
  /** The recipe is harmful, so it takes no approval. */
  blocked?: boolean
  /**
   * Saves the fields that the owner changed on a stored recipe, with the code that the form shows, which the session
   * lanes hold for, and the switches that the owner changed. The form moves onto the stored version only after this
   * resolves.
   */
  onChange?: (fields: RecipeChanges, shownModule: string | undefined, grants: readonly RecipeGrant[]) => Promise<RecipeEditResult>
  /** Adds a new recipe with every field. The form stays with its edits when the result says `name-taken`. */
  onSave?: (fields: RecipeFields & Pick<Recipe, 'keepsSessionMode'>) => Promise<RecipeAddResult>
}>()

const emit = defineEmits<{
  /** The owner drops the edits. A new recipe leaves the page, and a stored one shows its saved fields again. */
  (e: 'discard'): void
  /** The owner approves the version that the form shows, a proposal or a new version. */
  (e: 'approve', shown: RecipeFields): void
  /** The owner rejects the proposal or the new version, which then goes. */
  (e: 'reject'): void
  /** The owner opens the history of the recipe, or of the recipe that a new version changes. `change` opens it on the new version. */
  (e: 'history', on?: 'change'): void
}>()

/** The timers of a new recipe, which has none, as one value, so the list sees no new array. */
const NO_TIMERS: readonly CardTimerView[] = Object.freeze([])

const cardRuntime = useCardRuntimeStore()
const recipesStore = useRecipesStore()
/** With reduced motion, the section of the timers comes and goes at once. */
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)
/** The repeating timers that the cards of this recipe set, in every conversation. */
const recipeTimers = computed(() => props.recipe ? cardRuntime.timers.filter(timer => timer.recipeId === props.recipe?.id && timerRepeats(timer)) : NO_TIMERS)

const { t, locale } = useI18n()
const laneLabels = computed(() => ({
  terminal: t('settings.pages.modules.memory-long-term.recipes.session_mode.lanes.terminal'),
  computer_use: t('settings.pages.modules.memory-long-term.recipes.session_mode.lanes.computer_use'),
}))
const permissionLabels = useRecipePermissionLabels()

/** The cards preview waits this long after the last keystroke before it loads the code again. */
const PREVIEW_DEBOUNCE_MS = 400

/** The capabilities that the owner can allow for good, so their rows have a switch. */
const HELD_KINDS = new Set<string>(CARD_HELD_KINDS)

// The page lists the lanes of the Host. The assignment fails when the Host names a lane that a recipe cannot keep.
const LANES: readonly RecipeHostLane[] = HOST_LANES
const HOST_LANE_ICONS: Record<RecipeHostLane, string> = {
  terminal: 'i-mingcute:terminal-box-line',
  computer_use: 'i-mingcute:computer-line',
}

function emptyRow(): AnswerRow {
  return { meaning: '', action: 'reply', hint: '', recipeId: '' }
}

function rowFrom(meaning: string, action: DecisionAction | undefined): AnswerRow {
  return {
    meaning,
    action: action?.kind ?? 'reply',
    hint: action?.kind === 'hint' ? action.text : '',
    recipeId: action?.kind === 'recipe' ? action.recipeId : '',
  }
}

/** Reads the answer rows of a stored decision. Choices keep their order. */
function rowsFrom(decision: NonNullable<Recipe['decision']>): AnswerRow[] {
  const { question, actions } = decision
  if (question.type === 'noul')
    return [rowFrom(question.criteria.true, actions.true), rowFrom(question.criteria.false, actions.false)]
  return Object.entries(question.criteria).map(([key, meaning]) => rowFrom(meaning, actions[key]))
}

/** The form of a stored recipe, or of a new one. It is also the baseline that tells whether the form changed. */
function formOf(recipe: Recipe | undefined): RecipeForm {
  const decision = recipe?.decision
  const words = commandWordsOf(recipe?.keywords ?? [])
  return {
    name: recipe?.name ?? '',
    description: recipe?.description ?? '',
    instructions: recipe?.instructions ?? '',
    // The field shows `/` outside the box, so each row holds the code word in its standard form without the slash.
    keywords: words.length ? words.map(bareCommandWordOf) : [''],
    background: recipe?.background ?? false,
    module: recipe?.module ?? '',
    cards: (recipe?.cards ?? []).map(card => ({ name: card.name, exampleData: JSON.stringify(card.example.data, null, 2), exampleText: card.example.text })),
    question: decision?.question.instructions ?? '',
    questionType: decision?.question.type ?? 'noul',
    answers: decision ? rowsFrom(decision) : [emptyRow(), emptyRow()],
    permissions: (recipe?.permissions ?? []).map(permission => ({ kind: permission.kind, purpose: permission.purpose, allowed: permission.allowed ?? false, stored: permission.allowed ?? false })),
    keepsSessionMode: { terminal: recipe?.keepsSessionMode?.includes('terminal') ?? false, computer_use: recipe?.keepsSessionMode?.includes('computer_use') ?? false },
  }
}

/** The field of what a recipe does that each field of the form edits. The switches and the session lanes go apart. */
const CONTENT_OF_FORM = {
  name: 'name',
  description: 'description',
  instructions: 'instructions',
  keywords: 'keywords',
  background: 'background',
  module: 'module',
  cards: 'cards',
  question: 'decision',
  questionType: 'decision',
  answers: 'decision',
} as const satisfies Partial<Record<keyof RecipeForm, RecipeContentKey>>

/** The content fields that differ between two forms. */
function contentKeysBetween(before: RecipeForm, after: RecipeForm): RecipeContentKey[] {
  const keys = Object.entries(CONTENT_OF_FORM).filter(([field]) => JSON.stringify(before[field as keyof RecipeForm]) !== JSON.stringify(after[field as keyof RecipeForm]))
  return [...new Set(keys.map(([, key]) => key))]
}

const draftKey = props.recipe?.id ?? `new:${props.type}`
const kept = drafts.get(draftKey)
const form = reactive<RecipeForm>(kept?.form ?? formOf(props.recipe))
/**
 * The stored version that the form stands on. Every field that the owner did not change here shows it, and an approval
 * holds for it. `rebase` moves the form onto each newer version.
 */
const base = shallowRef<Recipe | undefined>(kept ? kept.base : props.recipe && cloneDeep(toRaw(props.recipe)))
const baseForm = computed(() => formOf(base.value))
/** The fields that the owner changed here and that also changed in storage since. Save keeps the owner's. */
const conflicted = ref<RecipeContentKey[]>(kept?.conflicts ?? [])
/** Set while a save runs, so a second press waits. The form moves onto newer versions after it. */
const saving = ref(false)
/** Set when the session lanes that the owner changed did not save, because the code that the page shows changed. */
const lanesLeft = ref(false)
/** Set after the page left. A save that ends then keeps its form as a draft. */
let unmounted = false

/** The fields of what the recipe does that the owner changed here. */
function editedKeys() {
  return contentKeysBetween(baseForm.value, form)
}
/** Whether the form holds a change of the owner: a field, the switch of a capability, or a session lane. */
function hasEdits() {
  return editedKeys().length > 0
    || form.permissions.some(permission => permission.allowed !== permission.stored)
    || !isEqual(form.keepsSessionMode, baseForm.value.keepsSessionMode)
}
const edited = computed(editedKeys)
const lanesEdited = computed(() => !isEqual(form.keepsSessionMode, baseForm.value.keepsSessionMode))
const dirty = computed(hasEdits)
const conflicts = computed(() => conflicted.value.filter(key => edited.value.includes(key)))

/**
 * Puts the form on the stored version `next`. A field that the owner did not change since `from` shows `next`. A field
 * that the owner changed keeps the edit, and a change of it in storage marks a conflict. The switches of the
 * capabilities work the same way. The session lanes hold for the code that the page shows, so a change of the lanes goes
 * when that code changes, and the note under the lanes asks the owner to set them again.
 */
function rebase(next: Recipe | undefined, from: RecipeForm) {
  const target = formOf(next)
  const code = form.module
  for (const [field, key] of Object.entries(CONTENT_OF_FORM) as Array<[keyof typeof CONTENT_OF_FORM, RecipeContentKey]>) {
    if (isEqual(form[field], from[field]))
      Object.assign(form, { [field]: cloneDeep(target[field]) })
    else if (!isEqual(target[field], from[field]) && !conflicted.value.includes(key))
      conflicted.value = [...conflicted.value, key]
  }
  form.permissions = target.permissions.map((permission) => {
    const same = (entry: RecipeForm['permissions'][number]) => entry.kind === permission.kind && entry.purpose === permission.purpose
    const mine = form.permissions.find(same)
    const before = from.permissions.find(same)
    return mine && before && mine.allowed !== before.allowed ? { ...permission, allowed: mine.allowed } : permission
  })
  const lanesChanged = !isEqual(form.keepsSessionMode, from.keepsSessionMode)
  if (!lanesChanged || form.module !== code) {
    form.keepsSessionMode = { ...target.keepsSessionMode }
    if (lanesChanged)
      lanesLeft.value = true
  }
  base.value = next && cloneDeep(toRaw(next))
}

// The form stands on the newest stored version, for example a version that the owner approved in chat, and a kept
// draft catches up when the page opens. A save moves the form itself when it ends.
watch(() => props.recipe && JSON.stringify(props.recipe), () => {
  if (!saving.value)
    rebase(props.recipe, baseForm.value)
}, { immediate: true })

/** Set when the form is saved as a new recipe, so the page that leaves keeps no draft of it. */
let added = false
/** A form with edits stays for the next visit. A form without edits has nothing to keep. */
function keepDraft() {
  if (hasEdits() && !added)
    drafts.set(draftKey, { form, base: base.value, conflicts: conflicted.value })
  else
    drafts.delete(draftKey)
}
onBeforeUnmount(() => {
  unmounted = true
  keepDraft()
})

/**
 * A recipe that waits for approval: a new version of a recipe, or a proposal. The approval takes the stored version, so
 * the owner saves or discards the edits first.
 */
const waiting = computed(() => {
  if (!props.recipe || props.recipe.approved || props.blocked)
    return undefined
  return props.recipe.replaces ? 'version' : 'proposal'
})

/**
 * Whether the page shows the code and the cards: the version that the form shows has them, or the owner wrote some. A
 * version that comes with code shows it at once, so an approval never holds for code that the page hid.
 */
const hasCode = computed(() => Boolean(base.value?.module || base.value?.cards?.length || form.module.trim() || form.cards.length))
/**
 * Only the desktop Host runs terminal commands and Computer Use, and only an approved recipe with cards starts turns,
 * so the lanes show there. Elsewhere the page saves no lanes. The stored ones stay while the code stays.
 */
const sessionModeShown = computed(() => isStageTamagotchi() && Boolean(props.recipe?.approved) && hasCode.value)

const recipeStorage = useRecipeStorageStore()
/** The storage that the saved code declares. The cards read the storage with the saved code, so a draft does not change it. */
const declaredStorage = ref<CardStorageDeclaration>()
// `storageOf` runs the module, so a blocked recipe declares nothing. What its cards stored still shows.
watch(() => props.blocked ? undefined : props.recipe?.module, async (module) => {
  declaredStorage.value = await storageOf(module, () => !props.blocked)
}, { immediate: true })
/**
 * What the cards of the recipe stored for the account that is signed in. A change that waits for approval has no
 * storage of its own: the cards of the recipe that it replaces keep the data.
 */
const storedRecord = computed(() => props.recipe ? recipeStorage.recordOf(props.recipe.replaces ?? props.recipe.id, PROFILE_CHAT_SCOPE_ID) : undefined)
/** The section shows when the code asks for storage, and also when stored data stays after the code stopped asking. */
const storageShown = computed(() => Boolean(declaredStorage.value || storedRecord.value))
const storageSummary = computed(() => {
  const record = storedRecord.value
  if (!record)
    return undefined
  return t('settings.pages.modules.memory-long-term.recipes.code.storage.summary', {
    size: formatBytes(new TextEncoder().encode(JSON.stringify(record.value)).length),
    time: intlFormatDistance(record.updatedAt, Date.now(), { locale: locale.value }),
    version: record.version,
  })
})
/** Why the cards no longer read the stored data, or `undefined` while they read it. */
const storageUnread = computed(() => {
  const record = storedRecord.value
  const declared = declaredStorage.value
  if (!record)
    return undefined
  // The code of a waiting change runs only after approval, so its message says what the approval loses.
  const change = Boolean(props.recipe?.replaces)
  if (!declared)
    return change ? t('settings.pages.modules.memory-long-term.recipes.code.storage.change_not_declared') : t('settings.pages.modules.memory-long-term.recipes.code.storage.not_declared')
  if (readsStorage(declared, record.version))
    return undefined
  return change ? t('settings.pages.modules.memory-long-term.recipes.code.storage.change_old_version') : t('settings.pages.modules.memory-long-term.recipes.code.storage.old_version')
})
const storageOpen = ref(false)
// Clearing deletes the data at once, so it takes two presses. Like the delete of a recipe, a mouse that leaves the
// button disarms it, and so does a loss of focus.
const clearArmed = ref(false)
async function clearStorage() {
  if (!clearArmed.value) {
    clearArmed.value = true
    return
  }
  clearArmed.value = false
  if (props.recipe)
    await recipeStorage.clear(props.recipe.replaces ?? props.recipe.id, PROFILE_CHAT_SCOPE_ID)
  storageOpen.value = false
}

function parsedData(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) }
  }
  catch {
    return undefined
  }
}

/** Yes or no has two fixed answers. Choices start with two and can grow. */
function setQuestionType(type: RecipeForm['questionType']) {
  form.questionType = type
  form.answers = [emptyRow(), emptyRow()]
}

/** The code words in their standard form, as the recipe stores them. */
const words = computed(() => commandWordsOf(form.keywords))

const questionTypeOptions = computed(() => (['noul', 'choice'] as const).map(type => ({ label: type === 'choice' ? t('settings.pages.modules.memory-long-term.recipes.decision.type.choice') : t('settings.pages.modules.memory-long-term.recipes.decision.type.noul'), value: type })))
const actionOptions = computed(() => [
  { label: t('settings.pages.modules.memory-long-term.recipes.decision.action.reply'), value: 'reply' },
  { label: t('settings.pages.modules.memory-long-term.recipes.decision.action.stay_quiet'), value: 'stay-quiet' },
  { label: t('settings.pages.modules.memory-long-term.recipes.decision.action.hint'), value: 'hint' },
  { label: t('settings.pages.modules.memory-long-term.recipes.decision.action.recipe'), value: 'recipe' },
])
const recipeOptions = computed(() => props.targets.filter(target => target.id !== props.recipe?.id).map(target => ({ label: target.name, value: target.id })))

function answerLabel(index: number) {
  if (form.questionType === 'noul')
    return index === 0 ? t('settings.pages.modules.memory-long-term.recipes.decision.yes_means') : t('settings.pages.modules.memory-long-term.recipes.decision.no_means')
  return t('settings.pages.modules.memory-long-term.recipes.decision.option')
}

/** Answer keys are true and false, or option names. */
function answerKey(index: number) {
  if (form.questionType === 'noul')
    return index === 0 ? 'true' : 'false'
  return `option_${index + 1}`
}

/** The action of an answer row. A row that replies as usual has none. */
function rowAction(row: AnswerRow): DecisionAction | undefined {
  switch (row.action) {
    case 'hint':
      return { kind: 'hint', text: row.hint.trim() }
    case 'recipe':
      return { kind: 'recipe', recipeId: row.recipeId }
    case 'stay-quiet':
      return { kind: 'stay-quiet' }
    default:
      return undefined
  }
}

function decisionOf(): NonNullable<Recipe['decision']> {
  const rows = form.answers
  const text = form.question.trim()
  const questionShape = form.questionType === 'noul'
    ? { type: 'noul' as const, instructions: text, criteria: { true: rows[0]!.meaning.trim(), false: rows[1]!.meaning.trim() } }
    : { type: 'choice' as const, instructions: text, criteria: Object.fromEntries(rows.map((row, index) => [answerKey(index), row.meaning.trim()])) }
  return {
    question: questionShape,
    actions: Object.fromEntries(rows.flatMap((row, index) => {
      const action = rowAction(row)
      return action ? [[answerKey(index), action]] : []
    })),
  }
}

/** Whether another card of the form has the name of this card. The chat registers each card by its name. */
function nameTaken(index: number) {
  const name = form.cards[index]!.name.trim()
  return Boolean(name) && form.cards.some((other, otherIndex) => otherIndex !== index && other.name.trim() === name)
}

/**
 * Whether another recipe has the name of the form. No two recipes share a name. A change that waits takes the name for
 * the recipe that it changes.
 */
const recipeNameTaken = computed(() => Boolean(recipeWithName(form.name, recipesStore.recipes, props.recipe?.replaces ?? props.recipe?.id)))

const canSave = computed(() => {
  if (!form.name.trim() || recipeNameTaken.value)
    return false
  // Both styles of recipe can bring code and cards, so the cards of both must read.
  if (!form.cards.every((card, index) => card.name.trim() && !nameTaken(index) && card.exampleText.trim() && parsedData(card.exampleData)))
    return false
  if (props.type === 'decision') {
    return Boolean(form.question.trim())
      && form.answers.every(row => row.meaning.trim() && (row.action !== 'hint' || row.hint.trim()) && (row.action !== 'recipe' || row.recipeId))
  }
  return Boolean(form.instructions.trim())
})

/**
 * The cards as the form holds them, for the preview beside them. A card whose example does not parse waits. The preview
 * of a stored recipe names it, so its cards ask for the capabilities that the recipe declares.
 */
const previewSource = computed(() => ({
  id: props.recipe?.id ?? `draft:${draftKey}`,
  module: form.module.trim() || undefined,
  cards: form.cards.flatMap((card) => {
    const data = parsedData(card.exampleData)
    return data && card.name.trim() ? [{ name: card.name.trim(), example: { data: data.value, text: card.exampleText } }] : []
  }),
}))
const preview = refDebounced(previewSource, PREVIEW_DEBOUNCE_MS)

const codeLines = computed(() => Array.from({ length: form.module.split('\n').length }, (_, index) => index + 1).join('\n'))
const gutter = ref<HTMLElement>()

function syncGutter(event: Event) {
  if (gutter.value)
    gutter.value.scrollTop = (event.target as HTMLTextAreaElement).scrollTop
}

function lanesOf(): Pick<Recipe, 'keepsSessionMode'> {
  const lanes = LANES.filter(lane => form.keepsSessionMode[lane])
  return sessionModeShown.value ? { keepsSessionMode: lanes.length ? lanes : undefined } : {}
}

/** The fields of what the recipe does that the owner changed on a stored recipe, with the session lanes. */
function changesOf(): RecipeChanges {
  const content = contentOf()
  const fields: Partial<RecipeFields> = Object.fromEntries(edited.value.map(key => [key, content[key]]))
  // The lanes go with a change of the code too, so they hold for the code that the page shows.
  return { ...fields, ...(lanesEdited.value || edited.value.includes('module') ? lanesOf() : {}) }
}

/**
 * The switches that the owner changed, each with the capability and the purpose that the page showed. The store sets
 * them on the capabilities that the recipe declares when it saves, so a switch never moves to another purpose.
 */
function grantsOf(): RecipeGrant[] {
  return form.permissions.filter(permission => permission.allowed !== permission.stored).map(({ kind, purpose, allowed }) => ({ kind, purpose, allowed }))
}

function contentOf(): RecipeFields {
  const permissions = form.permissions.length
    ? form.permissions.map(permission => ({ kind: permission.kind, purpose: permission.purpose, ...(permission.allowed ? { allowed: true } : {}) }))
    : undefined
  // The code and the cards belong to both styles of recipe. A recipe without code keeps none.
  const code = hasCode.value
    ? {
        module: form.module.trim() || undefined,
        cards: form.cards.map(card => ({ name: card.name.trim(), example: { data: parsedData(card.exampleData)!.value, text: card.exampleText.trim() } })),
      }
    : {}
  if (props.type === 'decision') {
    return { name: form.name.trim(), description: form.description.trim(), instructions: '', decision: decisionOf(), keywords: words.value, background: undefined, permissions, ...code }
  }
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    instructions: form.instructions.trim(),
    decision: undefined,
    keywords: words.value,
    background: form.background || undefined,
    permissions,
    ...code,
  }
}

async function save() {
  if (!canSave.value || saving.value)
    return
  if (!props.recipe) {
    saving.value = true
    const result = await props.onSave?.({ ...contentOf(), ...lanesOf() }).finally(() => {
      saving.value = false
    })
    // Another recipe took the name after the form checked it. The store read it, so the form shows the conflict.
    if (result === 'name-taken')
      return
    added = true
    drafts.delete(draftKey)
    return
  }
  // The form as it saves. An edit that comes while the save runs stays an edit.
  const submitted = cloneDeep(toRaw(form))
  const changes = changesOf()
  saving.value = true
  lanesLeft.value = false
  let result: RecipeEditResult | undefined
  try {
    result = await props.onChange?.(changes, 'module' in changes ? changes.module : base.value?.module, grantsOf())
  }
  catch (error) {
    console.warn('[recipes] The recipe did not save:', error)
    toast.error(t('settings.pages.modules.memory-long-term.recipes.save_failed'))
  }
  finally {
    saving.value = false
  }
  // The store reads the recipes again after each write. Until it has the recipe, the form stays on the version that it showed.
  const stored = recipesStore.recipes.find(entry => entry.id === draftKey) ?? props.recipe
  if (result === 'saved' || result === 'lanes-left') {
    // The fields that the save wrote are the owner's, so they conflict no more. The form moves onto the version that
    // the save stored, from the form as it saved.
    conflicted.value = conflicted.value.filter(key => !(key in changes))
    rebase(stored, submitted)
    if (result === 'lanes-left')
      lanesLeft.value = true
  }
  else if (result !== 'gone') {
    // The save did not land, so the form keeps every edit and catches up with what came while it ran.
    rebase(stored, baseForm.value)
  }
  if (unmounted)
    keepDraft()
}

function discard() {
  Object.assign(form, formOf(props.recipe))
  base.value = props.recipe && cloneDeep(toRaw(props.recipe))
  conflicted.value = []
  lanesLeft.value = false
  drafts.delete(draftKey)
  emit('discard')
}
</script>

<template>
  <div :class="['flex flex-col', 'gap-6']">
    <div v-if="waiting || $slots.notice" :class="['flex flex-col', 'gap-3']">
      <div v-if="waiting" :class="['flex flex-wrap items-center', 'gap-3', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900/60', 'px-3 py-2.5']">
        <span
          :class="['i-mingcute:shield-shape-line', 'shrink-0 text-base', waiting === 'version' ? 'text-red-600 dark:text-red-400' : 'text-neutral-500 dark:text-neutral-400']"
          aria-hidden="true"
        />
        <div :class="['min-w-0 flex-1 basis-40', 'flex flex-col', 'gap-0.5']">
          <p :class="['text-balance text-xs font-medium', waiting === 'version' ? 'text-red-600 dark:text-red-400' : 'text-neutral-700 dark:text-neutral-300']">
            {{ waiting === 'version' ? t('settings.pages.modules.memory-long-term.recipes.new_version_note') : t('settings.pages.modules.memory-long-term.recipes.pending_short') }}
          </p>
          <p v-if="dirty" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.modules.memory-long-term.recipes.approve_unsaved') }}
          </p>
        </div>
        <div :class="['ms-auto flex items-center', 'gap-2']">
          <Button v-if="waiting === 'version'" size="sm" icon="i-mingcute:history-line" :label="t('settings.pages.modules.memory-long-term.recipes.history.view_changes')" @click="emit('history', 'change')" />
          <Button size="sm" icon="i-mingcute:close-line" :label="t('settings.pages.modules.memory-long-term.recipes.reject')" @click="emit('reject')" />
          <Button size="sm" variant="primary" icon="i-mingcute:check-line" :label="t('settings.pages.modules.memory-long-term.recipes.approve')" :disabled="dirty || saving" @click="base && emit('approve', cloneDeep(recipeContentOf(base)))" />
        </div>
      </div>
      <!-- A message about the whole recipe, for example a block. -->
      <slot name="notice" />
    </div>
    <!--
      Two columns on a wide page: the fields on the left, and the body of the recipe on the right. The body is the code
      and the cards of a recipe that has them, else its steps or the answers of its question. A narrow page shows one
      column in the order of the fields.
    -->
    <div :class="['grid items-start', 'gap-x-8 gap-y-4', 'grid-cols-1 lg:grid-cols-[minmax(0,32rem)_minmax(0,1fr)]', hasCode ? 'lg:grid-rows-[auto_auto_1fr]' : 'lg:grid-rows-[auto_1fr]']">
      <div :class="['flex flex-col', 'gap-4', 'lg:col-start-1']">
        <!-- Who made the recipe. It is as wide as the fields, so its two ends stay close on a wide page. -->
        <slot name="author" />
        <FieldInput v-model="form.name" :label="t('settings.pages.modules.memory-long-term.recipes.add.name')" />
        <p v-if="recipeNameTaken" :class="['-mt-2 text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.modules.memory-long-term.recipes.add.name_taken') }}
        </p>
        <FieldInput v-model="form.description" :label="t('settings.pages.modules.memory-long-term.recipes.add.description')" />
        <template v-if="type === 'instructions'">
          <FieldValues v-model="form.keywords" value-prefix="/" :required="false" :label="t('settings.pages.modules.memory-long-term.recipes.add.keywords.label')">
            <template #description>
              <span :class="['text-wrap']">{{ t('settings.pages.modules.memory-long-term.recipes.add.keywords.description') }}</span>
            </template>
          </FieldValues>
        </template>
        <template v-else>
          <FieldInput v-model="form.question" :label="t('settings.pages.modules.memory-long-term.recipes.decision.question')" />
          <FieldSelect :model-value="form.questionType" :label="t('settings.pages.modules.memory-long-term.recipes.decision.type.label')" :options="questionTypeOptions" @update:model-value="value => setQuestionType(value as RecipeForm['questionType'])" />
        </template>
      </div>

      <div :class="['flex flex-col', 'gap-4', hasCode ? 'lg:col-start-1' : 'lg:col-start-2 lg:row-start-1 lg:row-span-2']">
        <FieldTextArea v-if="type === 'instructions'" v-model="form.instructions" :rows="hasCode ? 6 : 16" :required="false" :label="t('settings.pages.modules.memory-long-term.recipes.add.instructions')" textarea-class="!text-wrap" />
        <template v-else>
          <ol :class="['flex flex-col', 'gap-3']">
            <li
              v-for="(row, index) in form.answers"
              :key="index"
              :class="['flex flex-col', 'gap-3', 'rounded-lg', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-3']"
            >
              <FieldInput v-model="row.meaning" :label="answerLabel(index)" />
              <FieldSelect v-model="row.action" :label="t('settings.pages.modules.memory-long-term.recipes.decision.action.label')" :options="actionOptions" />
              <FieldInput v-if="row.action === 'hint'" v-model="row.hint" :label="t('settings.pages.modules.memory-long-term.recipes.decision.hint_text')" />
              <FieldSelect v-if="row.action === 'recipe'" v-model="row.recipeId" :label="t('settings.pages.modules.memory-long-term.recipes.decision.target_recipe')" :options="recipeOptions" />
              <div v-if="form.questionType !== 'noul' && form.answers.length > 2">
                <Button size="sm" icon="i-mingcute:delete-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.decision.remove_option')" @click="form.answers.splice(index, 1)" />
              </div>
            </li>
          </ol>
          <div v-if="form.questionType !== 'noul'">
            <Button size="sm" icon="i-mingcute:add-circle-line" :label="t('settings.pages.modules.memory-long-term.recipes.decision.add_option')" @click="form.answers.push(emptyRow())" />
          </div>
        </template>
      </div>

      <div :class="['flex flex-col', 'gap-4', 'lg:col-start-1']">
        <FieldCheckbox v-if="type === 'instructions'" v-model="form.background" :label="t('settings.pages.modules.memory-long-term.recipes.background.label')" :description="t('settings.pages.modules.memory-long-term.recipes.background.description')" />
        <template v-else>
          <FieldValues v-model="form.keywords" value-prefix="/" :required="false" :label="t('settings.pages.modules.memory-long-term.recipes.add.keywords.label')">
            <template #description>
              <span :class="['text-wrap']">{{ t('settings.pages.modules.memory-long-term.recipes.decision.keywords') }}</span>
            </template>
          </FieldValues>
          <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.modules.memory-long-term.recipes.decision.note') }}
          </p>
        </template>

        <!-- Every permission of the recipe, with its purpose. A switch waits for Save like every other field. -->
        <section v-if="form.permissions.length" :class="['flex flex-col', 'gap-2']">
          <div>
            <h2 :class="['text-sm font-medium']">
              {{ t('settings.pages.modules.memory-long-term.recipes.permissions.title') }}
            </h2>
            <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.permissions.description') }}
            </p>
          </div>
          <div :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-1.5']">
            <div v-for="(permission, index) in form.permissions" :key="index" :class="['flex items-center', 'gap-3', 'px-2 py-1.5']">
              <span :class="[RECIPE_PERMISSION_ICONS[permission.kind], 'shrink-0 text-lg', 'text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
              <div :class="['min-w-0 flex-1']">
                <div :class="['text-sm font-medium']">
                  {{ permissionLabels[permission.kind] }}
                </div>
                <div :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
                  {{ permission.purpose }}
                </div>
                <!--
                  Files and tools have no switch. The owner picks each file, and the folder of the recipe holds only its
                  own files. The owner allowed a tool when they connected its server or approve it in the chat.
                -->
                <div v-if="!HELD_KINDS.has(permission.kind)" :class="['text-xs', 'text-neutral-400 dark:text-neutral-500']">
                  {{ permission.kind === 'tools' ? t('settings.pages.modules.memory-long-term.recipes.permissions.tools_note') : t('settings.pages.modules.memory-long-term.recipes.permissions.files_note') }}
                </div>
              </div>
              <Checkbox v-if="recipe?.approved && HELD_KINDS.has(permission.kind)" v-model="permission.allowed" :aria-label="t('settings.pages.modules.memory-long-term.recipes.permissions.always', { name: permissionLabels[permission.kind] })" />
            </div>
            <p v-if="form.permissions.some(permission => HELD_KINDS.has(permission.kind))" :class="['px-2 pb-1', 'text-xs', 'text-neutral-400 dark:text-neutral-500']">
              {{ recipe?.approved ? t('settings.pages.modules.memory-long-term.recipes.permissions.approved_note') : t('settings.pages.modules.memory-long-term.recipes.permissions.pending_note') }}
            </p>
          </div>
        </section>

        <!--
          The repeating timers that the cards of this recipe set. The page of the timers lists the one-time ones too.
          The empty holder cancels the gap of the column, and the section spaces itself, so the section and its space
          come and go on one moving edge when the first timer comes or the last one stops.
        -->
        <div :class="['-mt-4']">
          <TransitionVertical :duration="edgeDuration">
            <section v-if="recipeTimers.length" :class="['flex flex-col', 'gap-2', 'pt-4']">
              <h2 :class="['text-sm font-medium']">
                {{ t('settings.pages.modules.memory-long-term.recipes.repeating_timers') }}
              </h2>
              <CardTimerList :timers="recipeTimers" :grouped="false" :show-recipe="false" />
            </section>
          </TransitionVertical>
        </div>

        <!-- The desktop lanes on which a turn that a card of this recipe started keeps the Auto or Full of its session. -->
        <section v-if="sessionModeShown" :class="['flex flex-col', 'gap-2']">
          <div>
            <h2 :class="['text-sm font-medium']">
              {{ t('settings.pages.modules.memory-long-term.recipes.session_mode.title') }}
            </h2>
            <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.session_mode.description') }}
            </p>
          </div>
          <div :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-1.5']">
            <div v-for="lane in LANES" :key="lane" :class="['flex items-center', 'gap-3', 'px-2 py-1.5']">
              <span :class="[HOST_LANE_ICONS[lane], 'shrink-0 text-lg', 'text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
              <div :class="['min-w-0 flex-1', 'text-sm font-medium']">
                {{ laneLabels[lane] }}
              </div>
              <Checkbox v-model="form.keepsSessionMode[lane]" :aria-label="t('settings.pages.modules.memory-long-term.recipes.session_mode.keep', { name: laneLabels[lane] })" />
            </div>
          </div>
          <p v-if="lanesLeft" :class="['text-xs', 'text-amber-600 dark:text-amber-400']">
            {{ t('settings.pages.modules.memory-long-term.recipes.session_mode.code_changed') }}
          </p>
        </section>
      </div>

      <div v-if="hasCode" :class="['flex flex-col', 'gap-6', 'lg:col-start-2 lg:row-start-1 lg:row-span-3']">
        <section :class="['flex flex-col', 'gap-2']">
          <div>
            <h2 :class="['text-sm font-medium']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.module') }}
            </h2>
            <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.module_description') }}
            </p>
          </div>
          <!-- The lines do not wrap, so the numbers in the gutter stay beside their lines. The gutter follows the scroll. -->
          <div :class="['grid grid-cols-[auto_minmax(0,1fr)]', 'h-[32rem]', 'overflow-hidden', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900/60', 'font-mono text-xs leading-relaxed', 'focus-within:ring-2 focus-within:ring-primary-300/60']">
            <pre ref="gutter" :class="['m-0', 'overflow-hidden', 'select-none', 'py-2.5 pl-3 pr-2', 'text-right', 'text-neutral-400 dark:text-neutral-500']" aria-hidden="true">{{ codeLines }}</pre>
            <textarea
              v-model="form.module"
              spellcheck="false"
              wrap="off"
              :aria-label="t('settings.pages.modules.memory-long-term.recipes.code.module')"
              :class="['resize-none', 'border-none bg-transparent outline-none', 'py-2.5 px-3', 'whitespace-pre', 'text-neutral-800 dark:text-neutral-100']"
              @scroll="syncGutter"
            />
          </div>
        </section>

        <!-- Only the desktop app runs code of its own device. A waiting change shows the steps of the recipe that it replaces. -->
        <RecipeLocalSteps v-if="recipe && isStageTamagotchi()" :recipe-id="recipe.replaces ?? recipe.id" :module="recipe.module" :blocked="blocked" />

        <section :class="['flex flex-col', 'gap-2']">
          <div>
            <h2 :class="['text-sm font-medium']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.cards') }}
            </h2>
            <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.cards_description') }}
            </p>
          </div>
          <div
            v-for="(card, index) in form.cards"
            :key="index"
            :class="['grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_22.5rem]', 'items-start gap-4', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-3']"
          >
            <div :class="['flex flex-col', 'gap-3']">
              <FieldInput v-model="card.name" :label="t('settings.pages.modules.memory-long-term.recipes.code.card_name')" />
              <p v-if="nameTaken(index)" :class="['-mt-2 text-xs', 'text-neutral-500 dark:text-neutral-400']">
                {{ t('settings.pages.modules.memory-long-term.recipes.code.name_taken') }}
              </p>
              <FieldTextArea v-model="card.exampleData" :rows="5" :label="t('settings.pages.modules.memory-long-term.recipes.code.example_data')" textarea-class="font-mono text-xs" />
              <p v-if="!parsedData(card.exampleData)" :class="['-mt-2 text-xs', 'text-neutral-500 dark:text-neutral-400']">
                {{ t('settings.pages.modules.memory-long-term.recipes.code.invalid_json') }}
              </p>
              <FieldInput v-model="card.exampleText" :label="t('settings.pages.modules.memory-long-term.recipes.code.example_text')" />
            </div>
            <ChatRecipeCardsPreview
              v-if="preview.cards.some(item => item.name === card.name.trim())"
              :source="{ ...preview, cards: preview.cards.filter(item => item.name === card.name.trim()) }"
            />
          </div>
        </section>

        <section v-if="storageShown" :class="['flex flex-col', 'gap-2']">
          <div>
            <h2 :class="['text-sm font-medium']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.storage.title') }}
            </h2>
            <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.storage.description') }}
            </p>
          </div>
          <div :class="['flex flex-col', 'gap-2', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-3']">
            <p v-if="!storedRecord" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.modules.memory-long-term.recipes.code.storage.empty') }}
            </p>
            <template v-else>
              <div :class="['flex flex-wrap items-center', 'gap-2']">
                <span :class="['text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ storageSummary }}</span>
                <Button
                  size="sm"
                  :icon="storageOpen ? 'i-mingcute:up-line' : 'i-mingcute:down-line'"
                  :label="storageOpen ? t('settings.pages.modules.memory-long-term.recipes.code.storage.hide') : t('settings.pages.modules.memory-long-term.recipes.code.storage.show')"
                  @click="storageOpen = !storageOpen"
                />
                <Button
                  size="sm"
                  :class="['ms-auto', clearArmed ? 'font-semibold text-red-500! dark:text-red-400!' : '']"
                  :icon="clearArmed ? 'i-mingcute:delete-2-fill' : 'i-mingcute:delete-2-line'"
                  :label="clearArmed ? t('settings.pages.modules.memory-long-term.recipes.code.storage.clear_confirm') : t('settings.pages.modules.memory-long-term.recipes.code.storage.clear')"
                  @click="clearStorage"
                  @pointerleave="(event: PointerEvent) => event.pointerType === 'mouse' && (clearArmed = false)"
                  @blur="clearArmed = false"
                />
              </div>
              <p v-if="storageUnread" :class="['text-xs', 'text-red-600 dark:text-red-400']">
                {{ storageUnread }}
              </p>
              <pre
                v-if="storageOpen"
                :class="['max-h-64 overflow-auto', 'rounded-lg', 'bg-white dark:bg-neutral-900', 'p-2', 'font-mono text-xs', 'text-neutral-700 dark:text-neutral-300', 'whitespace-pre-wrap break-all']"
              >{{ JSON.stringify(storedRecord.value, null, 2) }}</pre>
            </template>
          </div>
        </section>
      </div>
    </div>

    <!-- Save and Discard stay at the bottom of the page. They wait for the first change, except on a new recipe. -->
    <div
      :class="[
        'sticky bottom-0 z-10', '-mx-3 xl:-mx-4', 'px-3 xl:px-4 py-3',
        'flex items-center justify-end gap-2',
        'bg-white/90 dark:bg-neutral-950/90 backdrop-blur',
      ]"
    >
      <!-- A recipe that waits for its first approval never ran, so it has no history. -->
      <Button v-if="recipe && waiting !== 'proposal'" size="sm" icon="i-mingcute:history-line" :label="t('settings.pages.modules.memory-long-term.recipes.history.title')" :class="['shrink-0', conflicts.length ? '' : 'mr-auto']" @click="emit('history')" />
      <p v-if="conflicts.length" :class="['mr-auto', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.recipes.edit_conflict') }}
      </p>
      <Button
        size="sm"
        :label="recipe ? t('settings.pages.modules.memory-long-term.recipes.discard') : t('settings.pages.modules.memory-long-term.recipes.cancel')"
        :disabled="recipe ? !dirty : false"
        @click="discard"
      />
      <Button
        size="sm"
        variant="primary"
        :label="recipe ? t('settings.pages.modules.memory-long-term.recipes.save') : t('settings.pages.modules.memory-long-term.recipes.add.submit')"
        :disabled="!canSave || saving || (recipe ? !dirty : false)"
        :loading="saving"
        @click="save"
      />
    </div>
  </div>
</template>
