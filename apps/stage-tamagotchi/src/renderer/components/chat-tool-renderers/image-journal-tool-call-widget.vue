<script setup lang="ts">
import { CardView } from '@proj-airi/stage-ui/libs/cards'
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { IMAGE_JOURNAL_TOOL_NAME } from '../../stores/tools/builtin/image-journal'

/**
 * The details of one image journal call, in its row, as a tool card that the app draws itself: the title, the image and
 * its prompt, where the image went, the gallery entry, and the message to the model.
 */
const props = defineProps<{
  entryId: string
  title: string
  prompt?: string
  mode?: string
  message?: string
}>()

const { t, te } = useI18n()
const backgroundStore = useBackgroundStore()
const url = computed(() => backgroundStore.getBackgroundUrl(props.entryId))

/** Where the image went, in words. A mode without words shows as the tool wrote it. */
const mode = computed(() => {
  switch (props.mode) {
    case 'inline': return te('tamagotchi.stage.image-journal-tool-call.modes.inline') ? t('tamagotchi.stage.image-journal-tool-call.modes.inline') : props.mode
    case 'widget': return te('tamagotchi.stage.image-journal-tool-call.modes.widget') ? t('tamagotchi.stage.image-journal-tool-call.modes.widget') : props.mode
    case 'bg': return te('tamagotchi.stage.image-journal-tool-call.modes.bg') ? t('tamagotchi.stage.image-journal-tool-call.modes.bg') : props.mode
    case 'bg_widget': return te('tamagotchi.stage.image-journal-tool-call.modes.bg_widget') ? t('tamagotchi.stage.image-journal-tool-call.modes.bg_widget') : props.mode
    default: return props.mode
  }
})

// The card program of the tool cards, written for this tool. A part draws only with a value, so a field that the result
// leaves out has no part.
const program = computed(() => {
  const facts = [
    props.mode && 'Fact(data.labels.mode, data.mode)',
    'Fact(data.labels.entry, data.entryId)',
    props.message && 'Fact(data.labels.message, data.message)',
  ].filter(Boolean)
  const body = [
    url.value && 'Image(data.url, data.title)',
    props.prompt && 'Text(data.prompt, true)',
    `Facts([${facts.join(', ')}])`,
  ].filter(Boolean)
  return [
    'root = Card(body, data.title, "palette", data.labels.made)',
    `data = Query("${IMAGE_JOURNAL_TOOL_NAME}", {}, {})`,
    `body = [${body.join(', ')}]`,
  ].join('\n')
})

const data = computed(() => ({
  url: url.value,
  title: props.title,
  prompt: props.prompt,
  mode: mode.value,
  entryId: props.entryId,
  message: props.message,
  labels: {
    made: t('tamagotchi.stage.image-journal-tool-call.made'),
    mode: t('tamagotchi.stage.image-journal-tool-call.mode'),
    entry: t('tamagotchi.stage.image-journal-tool-call.entry'),
    message: t('tamagotchi.stage.image-journal-tool-call.message'),
  },
}))
</script>

<template>
  <CardView :program="program" :data="data" />
</template>
