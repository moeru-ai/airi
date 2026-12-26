<script setup lang="ts">
import type { ComputerUseViewOf } from './view'

import ComputerUseDelivery from './delivery.vue'
import ComputerUseKeycaps from './keycaps.vue'

import { CHIP, FACT_LABEL, FACT_VALUE, FACTS, LINE, LINE_ICON, NOTE, QUOTE } from './classes'
import { pointText } from './format'
import { useComputerUseLabels } from './use-labels'

/** Typing, keys, a keyboard sequence, focus, or the mouse, each with how AUV delivered it. */
const props = defineProps<{
  view: ComputerUseViewOf<'text' | 'keys' | 'keyboard' | 'focus' | 'move' | 'click' | 'drag'>
}>()

const { t, label } = useComputerUseLabels()
</script>

<template>
  <template v-if="props.view.kind === 'text'">
    <span :class="LINE">
      <span :class="[props.view.mode === 'paste' ? 'i-mingcute:paste-fill' : 'i-mingcute:keyboard-fill', LINE_ICON]" aria-hidden="true" />
      {{ props.view.mode === 'paste' ? t('tamagotchi.stage.computer-use-tool-call.pasted') : t('tamagotchi.stage.computer-use-tool-call.typed') }}
    </span>
    <div :class="QUOTE">
      {{ props.view.text }}
    </div>
    <ComputerUseDelivery :action="props.view.action" />
  </template>

  <template v-else-if="props.view.kind === 'keys'">
    <span :class="LINE">
      <span :class="['i-mingcute:command-fill', LINE_ICON]" aria-hidden="true" />
      {{ t('tamagotchi.stage.computer-use-tool-call.pressed') }}
      <ComputerUseKeycaps :keys="props.view.keys" />
      <span v-if="props.view.count" :class="NOTE">{{ t('tamagotchi.stage.computer-use-tool-call.repeat', { count: props.view.count }) }}</span>
      <span v-if="props.view.intervalMs" :class="NOTE">{{ t('tamagotchi.stage.computer-use-tool-call.interval', { ms: props.view.intervalMs }) }}</span>
      <span v-if="props.view.durationMs" :class="NOTE">{{ t('tamagotchi.stage.computer-use-tool-call.hold', { ms: props.view.durationMs }) }}</span>
    </span>
    <ComputerUseDelivery :action="props.view.action" />
  </template>

  <template v-else-if="props.view.kind === 'keyboard'">
    <span :class="LINE"><span :class="['i-mingcute:keyboard-fill', LINE_ICON]" aria-hidden="true" />{{ t('tamagotchi.stage.computer-use-tool-call.steps', { count: props.view.steps.length }, props.view.steps.length) }}</span>
    <div v-for="(step, index) in props.view.steps" :key="index" :class="['flex flex-col gap-1.5 rounded-lg px-2 py-1.5', 'bg-white dark:bg-neutral-900/60']">
      <span :class="['flex flex-wrap items-center gap-2 text-xs']">
        <span :class="['font-semibold tabular-nums text-primary-500 dark:text-primary-300']">{{ index + 1 }}</span>
        <ComputerUseKeycaps v-if="step.spec?.kind === 'press'" :keys="step.spec.keys" />
        <span v-else-if="step.spec?.kind === 'type_text'" :class="['break-words']">{{ t('tamagotchi.stage.computer-use-tool-call.typed') }} “{{ step.spec.text }}”</span>
        <code v-else-if="step.spec" :class="['break-all text-[11px]']">{{ step.spec.text }}</code>
      </span>
      <ComputerUseDelivery :action="step.action" />
    </div>
  </template>

  <template v-else-if="props.view.kind === 'focus'">
    <span :class="LINE"><span :class="['i-mingcute:edit-2-fill', LINE_ICON]" aria-hidden="true" />{{ t('tamagotchi.stage.computer-use-tool-call.focused', { query: props.view.query }) }}</span>
    <div :class="FACTS">
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.app') }}</span><span :class="FACT_VALUE">{{ props.view.app }}</span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.process') }}</span><span :class="FACT_VALUE">{{ props.view.pid }}</span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.control') }}</span><span :class="FACT_VALUE">{{ props.view.role }}<template v-if="props.view.title"> · {{ props.view.title }}</template></span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.value') }}</span><span :class="FACT_VALUE">{{ props.view.value }}</span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.ax-path') }}</span><span :class="FACT_VALUE">{{ props.view.path }}</span>
    </div>
    <ComputerUseDelivery :action="props.view.action" />
  </template>

  <template v-else-if="props.view.kind === 'move'">
    <span :class="LINE">
      <span :class="['i-mingcute:cursor-2-fill', LINE_ICON]" aria-hidden="true" />
      {{ t('tamagotchi.stage.computer-use-tool-call.moved') }} <span :class="['font-semibold tabular-nums']">{{ pointText(props.view.point) }}</span>
    </span>
    <ComputerUseDelivery :action="props.view.action" />
  </template>

  <template v-else-if="props.view.kind === 'click'">
    <span :class="LINE">
      <span :class="['i-mingcute:cursor-3-fill', LINE_ICON]" aria-hidden="true" />
      {{ t('tamagotchi.stage.computer-use-tool-call.clicked') }} <span :class="['font-semibold tabular-nums']">{{ pointText(props.view.onScreen) }}</span>
      <span :class="CHIP">{{ label('buttons', props.view.button) }}</span>
      <span v-if="props.view.count" :class="CHIP">{{ t('tamagotchi.stage.computer-use-tool-call.click-count', { count: props.view.count }) }}</span>
      <span :class="CHIP">{{ label('relative', props.view.relativeTo) }}</span>
      <span v-if="props.view.normalized" :class="CHIP">{{ t('tamagotchi.stage.computer-use-tool-call.normalized') }}</span>
      <ComputerUseKeycaps v-if="props.view.modifiers.length > 0" :keys="props.view.modifiers" />
    </span>
    <div :class="FACTS">
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.requested') }}</span><span :class="FACT_VALUE">{{ pointText(props.view.requested) }}</span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.on-screen') }}</span><span :class="FACT_VALUE">{{ pointText(props.view.onScreen) }}</span>
    </div>
    <ComputerUseDelivery :action="props.view.action" />
  </template>

  <template v-else>
    <span :class="LINE">
      <span :class="['i-mingcute:hand-grab-fill', LINE_ICON]" aria-hidden="true" />
      {{ t('tamagotchi.stage.computer-use-tool-call.dragged') }}
      <span :class="['font-semibold tabular-nums']">{{ pointText(props.view.start) }} → {{ pointText(props.view.end) }}</span>
      <span :class="CHIP">{{ label('buttons', props.view.button) }}</span>
      <span :class="CHIP">{{ t('tamagotchi.stage.computer-use-tool-call.duration', { ms: props.view.durationMs }) }}</span>
      <span :class="CHIP">{{ label('relative', props.view.relativeTo) }}</span>
      <span v-if="props.view.normalized" :class="CHIP">{{ t('tamagotchi.stage.computer-use-tool-call.normalized') }}</span>
    </span>
    <div :class="FACTS">
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.requested') }}</span>
      <span :class="FACT_VALUE">{{ pointText(props.view.requestedStart) }} → {{ pointText(props.view.requestedEnd) }}</span>
      <span :class="FACT_LABEL">{{ t('tamagotchi.stage.computer-use-tool-call.final') }}</span>
      <span :class="FACT_VALUE">{{ pointText(props.view.final) }}</span>
    </div>
    <ComputerUseDelivery :action="props.view.action" />
  </template>
</template>
