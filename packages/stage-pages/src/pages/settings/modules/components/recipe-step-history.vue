<script setup lang="ts">
import type { RecipeLocal, RecipeLocalVersion } from '@proj-airi/stage-ui/stores/chat/card-runtime'

import { localsOf } from '@proj-airi/stage-ui/libs/bubble-cards/recipe-card-check'
import { useCardRuntimeStore, versionFor, versionsOf } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { momentLabel } from '@proj-airi/stage-ui/utils'
import { Button, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import TextDiff from './text-diff.vue'

/**
 * The code that the steps of a recipe had before on this device. It has its own list, because the history of the recipe
 * holds only what every device shares.
 */
const props = defineProps<{
  recipeId: string
  /** The code of the recipe now, which says what each step does. */
  module?: string
  /** The recipe is harmful, so its code does not run. */
  blocked?: boolean
  /** The edit page keeps unsaved fields, so a restore waits. */
  unsaved?: boolean
}>()

const { t, locale } = useI18n()
const cardRuntime = useCardRuntimeStore()
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

const kept = shallowRef<RecipeLocal[]>([])
const sentences = shallowRef<Record<string, string>>({})
watch(() => [props.recipeId, props.module, cardRuntime.stepsChanged], async () => {
  const [locals, now] = await Promise.all([cardRuntime.stepsOf(props.recipeId), localsOf(props.module, () => !props.blocked)])
  kept.value = locals
  sentences.value = now
}, { immediate: true })

/** Each step with the code that belongs to the recipe now, and each version with other code. */
const steps = computed(() => kept.value.flatMap((local) => {
  const current = versionFor(local, sentences.value[local.name] ?? '') ?? local
  const others = versionsOf(local).filter(version => version.code !== current.code)
  return others.length ? [{ name: local.name, current, others }] : []
}))

const opened = ref(new Set<string>())
const keyOf = (name: string, version: RecipeLocalVersion) => `${name}:${version.savedAt}`
function toggle(key: string) {
  if (!opened.value.delete(key))
    opened.value.add(key)
}

const busy = ref(false)
async function restore(name: string, version: RecipeLocalVersion) {
  busy.value = true
  try {
    await cardRuntime.saveStep(props.recipeId, name, version.code, sentences.value[name] ?? version.sentence)
    opened.value.clear()
  }
  catch (error) {
    console.warn('[recipes] Failed to restore the code of a step:', error)
    toast.error(t('settings.pages.modules.memory-long-term.recipes.save_failed'))
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="steps.length" :class="['flex flex-col', 'gap-3', 'pt-4']">
    <h2 :class="['text-sm font-medium']">
      {{ t('settings.pages.modules.memory-long-term.recipes.history.steps') }}
    </h2>
    <div v-for="step in steps" :key="step.name" :class="['flex flex-col', 'gap-1']">
      <span :class="['px-2', 'font-mono text-xs font-medium']">{{ step.name }}</span>
      <div v-for="version in step.others" :key="version.savedAt">
        <button
          type="button"
          :aria-expanded="opened.has(keyOf(step.name, version))"
          :class="['w-full flex items-center gap-3', 'rounded-lg px-2 py-1.5', 'text-left text-sm', 'hover:bg-neutral-100 dark:hover:bg-neutral-900/60', 'focus-visible:outline-2 focus-visible:outline-primary-400']"
          @click="toggle(keyOf(step.name, version))"
        >
          <span :class="['min-w-0 flex-1']">{{ momentLabel(version.savedAt, Date.now(), locale) }}</span>
          <span :class="['i-mingcute:down-line', 'shrink-0 text-base', 'text-neutral-400 dark:text-neutral-500', 'transition-transform duration-250 motion-reduce:transition-none', opened.has(keyOf(step.name, version)) ? 'rotate-180' : '']" aria-hidden="true" />
        </button>
        <TransitionVertical :duration="edgeDuration">
          <div v-if="opened.has(keyOf(step.name, version))">
            <div :class="['flex flex-col gap-3', 'px-2 pb-3 pt-2']">
              <p v-if="version.problem" :class="['text-xs', 'text-neutral-700 dark:text-neutral-200']">
                {{ t('settings.pages.modules.memory-long-term.recipes.code.local_steps.stopped', { problem: version.problem }) }}
              </p>
              <TextDiff :before="step.current.code" :after="version.code" code />
              <div :class="['flex flex-wrap items-center justify-end gap-x-3 gap-y-2']">
                <p v-if="unsaved" :class="['min-w-0 flex-1 basis-48', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
                  {{ t('settings.pages.modules.memory-long-term.recipes.history.restore_unsaved') }}
                </p>
                <Button size="sm" icon="i-mingcute:history-anticlockwise-line" :label="t('settings.pages.modules.memory-long-term.recipes.history.restore')" :disabled="busy || unsaved" @click="restore(step.name, version)" />
              </div>
            </div>
          </div>
        </TransitionVertical>
      </div>
    </div>
  </section>
</template>
