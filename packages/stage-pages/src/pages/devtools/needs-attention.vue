<script setup lang="ts">
import type { CharacterSpeechState, ModuleSelectionState } from '@proj-airi/stage-ui/composables/use-settings-needs-attention'
import type { ProviderValidationStatus } from '@proj-airi/stage-ui/libs/providers/types'

import { providerKindIconOf, useSettingsNeedsAttention } from '@proj-airi/stage-ui/composables/use-settings-needs-attention'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { speechFieldsKeyOf } from '@proj-airi/stage-ui/stores/modules/speech'
import { PULL_INTERVAL_MS, useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Button, Checkbox, GhostButton } from '@proj-airi/ui'
import { useIntervalFn, useNow } from '@vueuse/core'
import { computed, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

const { t, locale } = useI18n()
const inputModeLabels = computed(() => ({
  'always-on': t('settings.pages.modules.hearing.sections.section.input-mode.always-on'),
  'push-to-talk': t('settings.pages.modules.hearing.sections.section.input-mode.push-to-talk'),
  'wake-word': t('settings.pages.modules.hearing.sections.section.input-mode.wake-word'),
}))
const selectionLabels = computed(() => ({
  'usable': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.selection-usable'),
  'provider-item': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.selection-provider-item'),
  'awaiting-check': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.selection-awaiting-check'),
  'unusable': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.selection-unusable'),
}))
const missingLabels = computed(() => ({
  'model': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-missing-model'),
  'voice': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-missing-voice'),
  'model-voice': t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-missing-model-voice'),
}))
const statusLabels = computed(() => ({
  unconfigured: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.status.unconfigured'),
  validating: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.status.validating'),
  configured: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.status.configured'),
  invalid: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.status.invalid'),
  bypassed: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.status.bypassed'),
}))
const kindLabels = computed(() => ({
  chat: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.kinds.chat'),
  vision: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.kinds.vision'),
  speech: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.kinds.speech'),
  transcription: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.kinds.transcription'),
  other: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.kinds.other'),
}))
const authStore = useAuthStore()
const providersStore = useProviderStore()
const providerConfigStore = useProviderConfigStore()
const {
  entries,
  restoreDismissed,
  characterSpeech,
  setSimulatedSpeechGap,
  moduleSelections,
  setSimulatedUnusable,
  voiceInput,
  setSimulatedVoiceInputGap,
} = useSettingsNeedsAttention()
const dismissedCount = computed(() => entries.value.filter(entry => entry.dismissed).length)
const now = useNow({ scheduler: cb => useIntervalFn(cb, 1000) })
const checking = shallowRef(false)

/** The provider kinds in the order that the page lists them. Other kinds come last, together. */
const KINDS = ['chat', 'vision', 'speech', 'transcription'] as const

function secondsOf(ms: number) {
  return Math.round(ms / 100) / 10
}

function listOf(names: string[]) {
  return new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(names)
}

/** The ids of the added providers, and of the providers that a check already covered. */
const ids = computed(() => [...new Set([
  ...Object.keys(providerConfigStore.addedProviders).filter(id => providerConfigStore.addedProviders[id]),
  ...Object.keys(providersStore.providerRuntimeState),
])])

/** The providers that the checks cover, with what their recent checks found. A provider that no check ran on yet has no runtime state. */
const rows = computed(() => ids.value.flatMap((id) => {
  const runtime = providersStore.providerRuntimeState[id]
  const metadata = providersStore.availableProvidersMetadata.find(entry => entry.id === id)
  if (!metadata)
    return []
  const times = runtime?.validationTimes ?? []
  const gaps = times.slice(1).map((time, index) => time - times[index]!)
  return [{
    id,
    name: metadata.localizedName,
    icon: metadata.icon ?? providerKindIconOf(metadata.category),
    kind: (KINDS as readonly string[]).includes(metadata.category) ? metadata.category : 'other',
    status: (providerConfigStore.providers[id]?.status ?? 'unconfigured') as ProviderValidationStatus,
    reason: runtime?.validationReason,
    lastCheck: times.at(-1),
    count: times.length,
    averageGap: gaps.length ? gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length : undefined,
    intervalMs: providersStore.getValidationIntervalMs(id),
    simulated: providersStore.simulatedValidationFailures.includes(id),
  }]
}).sort((left, right) => left.name.localeCompare(right.name)))

const groups = computed(() => ([...KINDS, 'other'] as const).flatMap((kind) => {
  const members = rows.value.filter(row => row.kind === kind)
  return members.length ? [{ kind, title: kindLabels.value[kind], rows: members }] : []
}))

/** The providers that also check themselves on a timer, by interval. */
const periodic = computed(() => {
  const byInterval = new Map<number, string[]>()
  for (const row of rows.value) {
    if (row.intervalMs > 0)
      byInterval.set(row.intervalMs, [...(byInterval.get(row.intervalMs) ?? []), row.name])
  }
  return [...byInterval].map(([intervalMs, names]) => ({ seconds: secondsOf(intervalMs), names: listOf(names) }))
})

function detailsOf(row: (typeof rows.value)[number]) {
  const parts = [
    statusLabels.value[row.status],
    row.lastCheck === undefined
      ? t('settings.pages.system.sections.section.developer.sections.section.needs-attention.not-checked')
      : t('settings.pages.system.sections.section.developer.sections.section.needs-attention.checked-ago', { seconds: Math.max(0, Math.round((now.value.getTime() - row.lastCheck) / 1000)) }),
  ]
  if (row.intervalMs > 0) {
    parts.push(t('settings.pages.system.sections.section.developer.sections.section.needs-attention.every', { seconds: secondsOf(row.intervalMs) }))
    if (row.averageGap !== undefined)
      parts.push(t('settings.pages.system.sections.section.developer.sections.section.needs-attention.measured', { count: row.count, seconds: secondsOf(row.averageGap) }))
  }
  return parts.join(' · ')
}

/** The provider of the speech, and whether the list can show it. */
function speechDetailsOf(speech: CharacterSpeechState) {
  if (!speech.provider || speech.provider === 'speech-noop')
    return t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-off')
  const missing = speechFieldsKeyOf(speech.missing)
  let status = t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-ready')
  if (!speech.providerUsable)
    status = t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-provider-unusable')
  else if (missing)
    status = missingLabels.value[missing]
  else if (speech.pending.length)
    status = t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-pending')
  return [speech.providerName ?? speech.provider, status].join(' · ')
}

function selectionNameOf(selection: ModuleSelectionState) {
  return selection.characterName === undefined ? selection.moduleTitle : `${selection.characterName} · ${selection.moduleTitle}`
}

/** Whether the microphone is on, the input mode, and whether Hearing can transcribe. */
const voiceInputDetails = computed(() => [
  voiceInput.value.microphoneOn ? t('settings.pages.system.sections.section.developer.sections.section.needs-attention.voice-input-mic-on') : t('settings.pages.system.sections.section.developer.sections.section.needs-attention.voice-input-mic-off'),
  inputModeLabels.value[voiceInput.value.mode],
  voiceInput.value.configured ? t('settings.pages.system.sections.section.developer.sections.section.needs-attention.voice-input-ready') : t('settings.pages.system.sections.section.developer.sections.section.needs-attention.voice-input-not-ready'),
].join(' · '))

// A forced check skips the cache of the last result, so every provider runs its check now.
async function checkAll() {
  checking.value = true
  try {
    await Promise.allSettled(rows.value.map(row => providersStore.validateProvider(row.id, { force: true })))
  }
  finally {
    checking.value = false
  }
}
</script>

<template>
  <div :class="['flex flex-col gap-5', 'pb-12']">
    <p :class="['m-0 text-sm text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.description') }}
    </p>

    <section :class="['flex flex-col gap-1', 'rounded-xl bg-neutral-50 px-4 py-3 dark:bg-neutral-900', 'text-sm']">
      <span :class="['text-xs text-neutral-500 dark:text-neutral-400']">{{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.timing-label') }}</span>
      <p :class="['m-0']">
        {{ authStore.isAuthenticated ? t('settings.pages.system.sections.section.developer.sections.section.needs-attention.timing-signed-in', { minutes: PULL_INTERVAL_MS / 60_000 }) : t('settings.pages.system.sections.section.developer.sections.section.needs-attention.timing-signed-out') }}
      </p>
      <p v-for="group in periodic" :key="group.seconds" :class="['m-0']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.timing-periodic', { names: group.names, seconds: group.seconds }) }}
      </p>
    </section>

    <div :class="['flex flex-wrap items-center gap-2']">
      <Button size="sm" icon="i-solar:refresh-linear" :loading="checking" :label="t('settings.pages.system.sections.section.developer.sections.section.needs-attention.check-all')" @click="checkAll" />
      <GhostButton size="sm" :disabled="!dismissedCount" @click="restoreDismissed()">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.restore-all', { count: dismissedCount }) }}
      </GhostButton>
    </div>

    <!-- What the settings home lists now, and the items that the person dismissed. -->
    <section :class="['flex flex-col gap-1.5']">
      <h2 :class="['m-0 px-1', 'text-xs font-normal text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.items-title') }}
      </h2>
      <p v-if="!entries.length" :class="['m-0 px-1 text-sm text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.items-empty') }}
      </p>
      <div v-else :class="['rounded-xl bg-neutral-50 px-1.5 py-1 dark:bg-neutral-900']">
        <div
          v-for="entry in entries"
          :key="entry.item.id"
          :class="['flex flex-wrap items-center gap-x-3 gap-y-1', 'px-2.5 py-2']"
        >
          <span :class="['size-4.5 shrink-0', entry.item.icon ?? entry.item.fallbackIcon]" />
          <span :class="['text-sm']">{{ entry.item.title }}</span>
          <span :class="['min-w-0 flex-1', 'text-xs text-neutral-500 dark:text-neutral-400']">{{ entry.item.detail }}</span>
          <span v-if="entry.dismissed" :class="['flex items-center gap-1', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.dismissed') }}
            <GhostButton size="sm" @click="restoreDismissed(entry.item.id)">
              {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.restore-one') }}
            </GhostButton>
          </span>
        </div>
      </div>
    </section>

    <p v-if="!rows.length" :class="['m-0 text-sm text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.empty') }}
    </p>
    <section v-for="group in groups" :key="group.kind" :class="['flex flex-col gap-1.5']">
      <h2 :class="['m-0 px-1', 'text-xs font-normal text-neutral-500 dark:text-neutral-400']">
        {{ group.title }}
      </h2>
      <div :class="['rounded-xl bg-neutral-50 px-1.5 py-1 dark:bg-neutral-900']">
        <div
          v-for="row in group.rows"
          :key="row.id"
          :class="['flex flex-wrap items-center gap-x-3 gap-y-1', 'px-2.5 py-2']"
        >
          <span :class="['size-4.5 shrink-0', row.icon]" />
          <span :class="['text-sm']">{{ row.name }}</span>
          <span :class="['min-w-0 flex-1', 'text-xs text-neutral-500 dark:text-neutral-400']">{{ detailsOf(row) }}</span>
          <label :class="['flex items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.simulate') }}
            <Checkbox :model-value="row.simulated" @update:model-value="providersStore.setSimulatedValidationFailure(row.id, $event)" />
          </label>
          <p
            v-if="row.reason"
            :class="['m-0 basis-full pl-7.5', 'font-mono text-xs break-all', 'text-neutral-400 dark:text-neutral-500']"
          >
            {{ row.reason }}
          </p>
        </div>
      </div>
    </section>

    <section v-if="moduleSelections.length" :class="['flex flex-col gap-1.5']">
      <h2 :class="['m-0 px-1', 'text-xs font-normal text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.selections-title') }}
      </h2>
      <div :class="['rounded-xl bg-neutral-50 px-1.5 py-1 dark:bg-neutral-900']">
        <div
          v-for="selection in moduleSelections"
          :key="selection.key"
          :class="['flex flex-wrap items-center gap-x-3 gap-y-1', 'px-2.5 py-2']"
        >
          <span :class="['size-4.5 shrink-0', selection.icon]" />
          <span :class="['text-sm']">{{ selectionNameOf(selection) }}</span>
          <span :class="['min-w-0 flex-1', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ selection.providerName ?? selection.provider }} · {{ selectionLabels[selection.state] }}
          </span>
          <label :class="['flex items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.simulate-unusable') }}
            <Checkbox :model-value="selection.simulated" @update:model-value="setSimulatedUnusable(selection.key, $event)" />
          </label>
        </div>
      </div>
    </section>

    <section v-if="characterSpeech.length" :class="['flex flex-col gap-1.5']">
      <h2 :class="['m-0 px-1', 'text-xs font-normal text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.speech-title') }}
      </h2>
      <div :class="['rounded-xl bg-neutral-50 px-1.5 py-1 dark:bg-neutral-900']">
        <div
          v-for="speech in characterSpeech"
          :key="speech.id"
          :class="['flex flex-wrap items-center gap-x-3 gap-y-1', 'px-2.5 py-2']"
        >
          <span :class="['size-4.5 shrink-0', providerKindIconOf('speech')]" />
          <span :class="['text-sm']">{{ speech.name }}</span>
          <span :class="['min-w-0 flex-1', 'text-xs text-neutral-500 dark:text-neutral-400']">{{ speechDetailsOf(speech) }}</span>
          <label :class="['flex items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.simulate-speech') }}
            <Checkbox :model-value="speech.simulated" @update:model-value="setSimulatedSpeechGap(speech.id, $event)" />
          </label>
        </div>
      </div>
    </section>

    <section :class="['flex flex-col gap-1.5']">
      <h2 :class="['m-0 px-1', 'text-xs font-normal text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.voice-input-title') }}
      </h2>
      <div :class="['rounded-xl bg-neutral-50 px-1.5 py-1 dark:bg-neutral-900']">
        <div :class="['flex flex-wrap items-center gap-x-3 gap-y-1', 'px-2.5 py-2']">
          <span :class="['size-4.5 shrink-0', providerKindIconOf('transcription')]" />
          <span :class="['text-sm']">{{ t('settings.pages.modules.hearing.title') }}</span>
          <span :class="['min-w-0 flex-1', 'text-xs text-neutral-500 dark:text-neutral-400']">{{ voiceInputDetails }}</span>
          <label :class="['flex items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.system.sections.section.developer.sections.section.needs-attention.simulate-voice-input') }}
            <Checkbox :model-value="voiceInput.simulated" @update:model-value="setSimulatedVoiceInputGap($event)" />
          </label>
        </div>
      </div>
    </section>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.sections.section.developer.sections.section.needs-attention.title
  subtitleKey: tamagotchi.settings.devtools.title
</route>
