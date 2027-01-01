<script setup lang="ts">
import type { RecipeLocal, RecipeLocalVersion } from '@proj-airi/stage-ui/stores/chat/card-runtime'

import { localsOf } from '@proj-airi/stage-ui/libs/bubble-cards/recipe-card-check'
import { useCardRuntimeStore, versionFor } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { Button } from '@proj-airi/ui'
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import RecipeCodeField from './recipe-code-field.vue'

/**
 * The steps that the scripts of a recipe run on this device, each with the code that this device keeps for it. The
 * owner changes the code here or deletes it, and the character then writes it again at the next run.
 */
const props = defineProps<{
  recipeId: string
  /** The code of the recipe as the page edits it, which names the steps. A step saves for the sentence that shows here. */
  module?: string
  /** The recipe is harmful, so its code does not run to name its steps. The code of this device still shows. */
  blocked?: boolean
}>()

/** The code that the owner changed, by the name of its step. The page saves it with its other fields. */
const edits = defineModel<Record<string, string>>({ required: true })

const { t } = useI18n()
const cardRuntime = useCardRuntimeStore()

const declared = shallowRef<Record<string, string>>({})
const kept = shallowRef<RecipeLocal[]>([])

watch(() => [props.module, props.blocked] as const, async ([module, blocked]) => {
  declared.value = blocked ? {} : await localsOf(module, () => !props.blocked)
}, { immediate: true })

async function read() {
  kept.value = await cardRuntime.stepsOf(props.recipeId)
}
// The character saves a step in the window of the chat, and this page shows it at once.
watch(() => [props.recipeId, cardRuntime.stepsChanged], read, { immediate: true })

/** The steps of the code, and after them the kept ones that the code names no more. */
const steps = computed(() => {
  const names = new Set([...Object.keys(declared.value), ...kept.value.map(step => step.name)])
  return [...names].map((name) => {
    const does = declared.value[name]
    const local = kept.value.find(step => step.name === name)
    const version = local && does !== undefined ? versionFor(local, does) : undefined
    return { name, does, code: (version ?? local)?.code, status: local && does !== undefined ? statusOf(version) : undefined }
  })
})

/** What the owner has to know about the code: that no run of it is confirmed, or why it does not run now. */
function statusOf(version: RecipeLocalVersion | undefined) {
  if (version && !version.problem)
    return version.unconfirmed ? t('settings.pages.modules.memory-long-term.recipes.code.local_steps.unconfirmed') : undefined
  return version?.problem ? t('settings.pages.modules.memory-long-term.recipes.code.local_steps.stopped', { problem: version.problem }) : t('settings.pages.modules.memory-long-term.recipes.code.local_steps.outdated')
}

/** Keeps an edit, or drops it when the code is the saved one again. */
function edit(name: string, code: string, saved: string) {
  const { [name]: _before, ...others } = edits.value
  edits.value = code === saved ? others : { ...others, [name]: code }
}

// A delete takes two presses, as the delete of the stored data beside it does.
const armed = ref<string>()
async function remove(name: string) {
  if (armed.value !== name) {
    armed.value = name
    return
  }
  armed.value = undefined
  try {
    await cardRuntime.removeStep(props.recipeId, name)
  }
  catch (error) {
    console.warn('[recipes] The code of a step was not deleted:', error)
    toast.error(t('settings.pages.modules.memory-long-term.recipes.code.local_steps.delete_failed'))
    return
  }
  const { [name]: _edit, ...others } = edits.value
  edits.value = others
}
function disarm(event: PointerEvent) {
  if (event.pointerType === 'mouse')
    armed.value = undefined
}
</script>

<template>
  <section v-if="steps.length" :class="['flex flex-col', 'gap-2']">
    <div>
      <h2 :class="['text-sm font-medium']">
        {{ t('settings.pages.modules.memory-long-term.recipes.code.local_steps.title') }}
      </h2>
      <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.recipes.code.local_steps.description') }}
      </p>
    </div>
    <div v-for="step in steps" :key="step.name" :class="['flex flex-col', 'gap-2', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900/60', 'p-3']">
      <div :class="['flex items-start', 'gap-2']">
        <div :class="['min-w-0 flex-1', 'flex flex-col', 'gap-0.5']">
          <span :class="['font-mono text-xs font-medium']">{{ step.name }}</span>
          <span v-if="step.does" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ step.does }}</span>
        </div>
        <Button
          v-if="step.code"
          size="sm"
          :class="['shrink-0', armed === step.name ? 'font-semibold text-red-500! dark:text-red-400!' : '']"
          :icon="armed === step.name ? 'i-mingcute:delete-2-fill' : 'i-mingcute:delete-2-line'"
          :label="armed === step.name ? t('settings.pages.modules.memory-long-term.recipes.code.local_steps.delete_confirm') : t('settings.pages.modules.memory-long-term.recipes.code.local_steps.delete')"
          @click="remove(step.name)"
          @pointerleave="disarm"
          @blur="armed = undefined"
        />
      </div>
      <RecipeCodeField
        v-if="step.code"
        :model-value="edits[step.name] ?? step.code"
        :label="t('settings.pages.modules.memory-long-term.recipes.code.local_steps.code', { name: step.name })"
        :class="['max-h-64', 'rounded-lg', 'bg-white dark:bg-neutral-900']"
        @update:model-value="edit(step.name, $event, step.code)"
      />
      <p v-if="step.status" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ step.status }}
      </p>
      <p v-if="!step.code" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.recipes.code.local_steps.empty') }}
      </p>
    </div>
  </section>
</template>
