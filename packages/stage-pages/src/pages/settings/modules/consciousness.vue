<script setup lang="ts">
import type { ChatReasoningChoice } from '@proj-airi/provider-inference'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { RadioCardManySelect, RadioCardSimple, ScrollRow } from '@proj-airi/stage-ui/components'
import { ChatProviderSetupCallout } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useAnalytics } from '@proj-airi/stage-ui/composables'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useConsciousnessStore } from '@proj-airi/stage-ui/stores/modules/consciousness'
import { useConsciousnessSettingsStore } from '@proj-airi/stage-ui/stores/modules/consciousness-settings'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, FieldCheckbox, FieldRange, FieldSelect, SettingsCard } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import { moduleModelSearchKey, moduleProviderSearchKey } from './module-model-search'

const authStore = useAuthStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const airiCardStore = useAiriCardStore()
const consciousnessStore = useConsciousnessStore()
const consciousnessSettingsStore = useConsciousnessSettingsStore()
const { configuredProviders } = storeToRefs(providerStore)
const { moduleChatProvidersMetadata } = storeToRefs(providersStore)
const { temperatureEnabled, topPEnabled } = storeToRefs(consciousnessSettingsStore)
const {
  activeProvider,
  activeModel,
  customModelName,
  modelSearchQuery,
  supportsModelListing,
  providerModels,
  activeModelRequiresReasoning,
  activeModelUsesProviderReasoningDefault,
  isLoadingActiveProviderModels,
  activeProviderModelError,
  temperature,
  topP,
} = storeToRefs(consciousnessStore)

const { t } = useI18n()
const { trackModelSwitched } = useAnalytics()
watch(activeProvider, async (provider) => {
  if (!provider)
    return

  await consciousnessStore.loadModelsForProvider(provider)
}, { immediate: true })

function updateCustomModelName(value: string) {
  customModelName.value = value
}

function selectModel(modelId: string) {
  const previousModelId = activeModel.value
  activeModel.value = modelId

  if (previousModelId !== modelId)
    trackModelSwitched(previousModelId || 'none', modelId)
}

async function handleDeleteProvider(providerId: string) {
  await airiCardStore.clearProviderSelections(providerId)
  await providersStore.deleteProvider(providerId)
}

/** The levels that have a name of their own. Another level that a provider lists shows as it is. */
function choiceLabel(choice: ChatReasoningChoice) {
  switch (choice) {
    case 'disabled': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.disabled')
    case 'enabled': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.enabled')
    case 'minimal': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.minimal')
    case 'low': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.low')
    case 'medium': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.medium')
    case 'high': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.high')
    case 'xhigh': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.xhigh')
    case 'max': return t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.max')
    default: return choice
  }
}

/** The thinking of the selected model, as each request of it carries it. */
const reasoning = computed(() => consciousnessStore.reasoningOf(activeProvider.value, activeModel.value))

/** The choice that requests of the selected model carry. A request without a choice shows as the default. */
const shownReasoning = computed(() => reasoning.value.requested ?? 'default')

const reasoningOptions = computed(() => {
  const byDefault = reasoning.value.default
  return [
    {
      label: byDefault
        ? t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.default-with-level', { level: choiceLabel(byDefault) })
        : t('settings.pages.modules.consciousness.sections.section.model-options.thinking.options.default'),
      value: 'default',
    },
    ...reasoning.value.choices.map(choice => ({ label: choiceLabel(choice), value: choice })),
  ]
})

async function updateReasoning(value: string | undefined) {
  if (value)
    await consciousnessSettingsStore.setReasoningLevel(activeProvider.value, activeModel.value, value)
}

async function updateTemperatureEnabled(value: boolean) {
  await consciousnessSettingsStore.setTemperatureEnabled(value)
}

async function updateTopPEnabled(value: boolean) {
  await consciousnessSettingsStore.setTopPEnabled(value)
}
</script>

<template>
  <ChatProviderSetupCallout v-if="isCustomProvidersDisabled() && !authStore.isAuthenticated" @sign-in="authStore.requestLogin()" />
  <SettingsCard v-else>
    <div v-if="!isCustomProvidersDisabled()">
      <div class="flex flex-col gap-4">
        <div>
          <h2
            :class="[
              'text-lg text-neutral-500',
              'md:text-2xl',
              'dark:text-neutral-500',
            ]"
          >
            {{ t('settings.pages.providers.title') }}
          </h2>
          <div class="text-neutral-400 dark:text-neutral-400">
            <span>{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.description') }}</span>
          </div>
        </div>
        <div class="max-w-full">
          <ScrollRow
            v-if="moduleChatProvidersMetadata.length > 0"
            as="fieldset"
            role="radiogroup"
          >
            <RadioCardSimple
              v-for="metadata in moduleChatProvidersMetadata"
              :id="metadata.id"
              :key="metadata.id"
              v-model="activeProvider"
              :data-settings-search="moduleProviderSearchKey('consciousness', metadata.id)"
              name="provider"
              :value="metadata.id"
              :title="metadata.localizedName || 'Unknown'"
              :description="metadata.localizedDescription"
            >
              <template v-if="!metadata.id.startsWith('official-provider')" #topRight>
                <button
                  type="button"
                  :class="[
                    'rounded',
                    'bg-neutral-100',
                    'p-1',
                    'text-neutral-600',
                    'transition-colors',
                    'dark:bg-neutral-800/60 dark:text-neutral-300',
                    'hover:bg-neutral-200',
                    'dark:hover:bg-neutral-700/60',
                  ]"
                  @click.stop.prevent="handleDeleteProvider(metadata.id)"
                >
                  <div class="i-solar:trash-bin-trash-bold-duotone text-base" />
                </button>
              </template>

              <template v-if="configuredProviders[metadata.id] === false" #bottomRight>
                <div
                  :class="[
                    'rounded',
                    'bg-amber-100',
                    'px-2 py-0.5',
                    'text-xs text-amber-700 font-medium',
                    'dark:bg-amber-900/30 dark:text-amber-300',
                  ]"
                >
                  {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.health_check_failed') }}
                </div>
              </template>
            </RadioCardSimple>
            <RouterLink
              to="/settings/providers"
              :class="[
                'relative min-w-50 w-fit',
                'flex flex-col items-center justify-center',
                'rounded-xl p-4',
                'border-2 border-solid border-neutral-100',
                'bg-white dark:border-neutral-900',
                'dark:bg-neutral-900/20',
                'hover:bg-neutral-50 dark:hover:bg-neutral-900/50',
                'transition-all duration-200 ease-in-out',
              ]"
            >
              <div
                :class="[
                  'i-solar:add-circle-line-duotone',
                  'text-2xl text-neutral-500',
                  'dark:text-neutral-500',
                ]"
              />
              <div
                :class="[
                  'bg-dotted-neutral-200/80',
                  'dark:bg-dotted-neutral-700/50',
                  'absolute inset-0 z--1',
                ]"

                style="background-size: 10px 10px; mask-image: linear-gradient(165deg, white 30%, transparent 50%);"
              />
            </RouterLink>
          </ScrollRow>
          <div v-else>
            <RouterLink
              :class="[
                'flex items-center gap-3',
                'rounded-lg',
                'bg-neutral-50',
                'p-4',
                'transition-colors duration-200 ease-in-out',
                'dark:bg-neutral-800',
              ]"
              to="/settings/providers"
            >
              <div
                :class="[
                  'i-solar:warning-circle-line-duotone',
                  'text-2xl text-amber-500',
                  'dark:text-amber-400',
                ]"
              />
              <div class="flex flex-col">
                <span class="font-medium">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_providers_configured_title') }}</span>
                <span class="text-sm text-neutral-400 dark:text-neutral-500">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_providers_configured_description') }}</span>
              </div>
              <div
                :class="[
                  'i-solar:arrow-right-line-duotone',
                  'ml-auto',
                  'text-xl text-neutral-400',
                  'dark:text-neutral-500',
                ]"
              />
            </RouterLink>
          </div>
        </div>
      </div>
    </div>

    <!-- Model selection section -->
    <div v-if="activeProvider && supportsModelListing">
      <div class="flex flex-col gap-4">
        <div>
          <h2
            :class="[
              'text-lg',
              'text-neutral-500',
              'md:text-2xl',
              'dark:text-neutral-400',
            ]"
          >
            {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title') }}
          </h2>
          <div
            :class="[
              'flex flex-col items-start gap-1',
              'text-neutral-400',
              'md:flex-row md:items-center md:justify-between',
              'dark:text-neutral-400',
            ]"
          >
            <span v-if="!isCustomProvidersDisabled()">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.subtitle') }}</span>
            <span
              v-if="activeModel" :class="[
                'text-sm text-neutral-400 font-medium',
                'dark:text-neutral-400',
              ]"
            >{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.current_model_label') }} {{ activeModel }}</span>
          </div>
        </div>

        <!-- Loading state -->
        <div
          v-if="isLoadingActiveProviderModels" :class="[
            'flex items-center justify-center',
            'py-4',
          ]"
        >
          <div class="mr-2 animate-spin">
            <div class="i-solar:spinner-line-duotone text-xl" />
          </div>
          <span>{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.loading') }}</span>
        </div>

        <!-- Error state -->
        <template v-else-if="activeProviderModelError">
          <Alert tone="danger" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.error')">
            <pre :class="['whitespace-pre-wrap break-all']">{{ String(activeProviderModelError) }}</pre>
          </Alert>
          <!-- Manual model input fallback when model list fails to load -->
          <div v-if="!isCustomProvidersDisabled()" class="mt-2">
            <label
              :class="[
                'mb-1',
                'block',
                'text-sm font-medium',
              ]"
            >
              {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_name') }}
            </label>
            <input
              v-model="activeModel" type="text"
              :class="[
                'w-full',
                'border border-neutral-300 rounded',
                'bg-white',
                'px-3 py-2',
                'dark:border-neutral-700 dark:bg-neutral-900',
              ]"
              :placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_placeholder')"
            >
          </div>
        </template>

        <!-- No models available - Allow custom model input via search -->
        <!-- Only show when there are truly no models (not when fetch error occurred) to avoid competing UIs -->
        <template v-else-if="providerModels.length === 0 && !isLoadingActiveProviderModels && !activeProviderModelError">
          <Alert tone="warning" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models')">
            <span v-if="!isCustomProvidersDisabled()">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models_description') }}</span>
          </Alert>

          <!-- Using the new RadioCardManySelect component - works with empty list for custom input -->
          <RadioCardManySelect
            v-model:search-query="modelSearchQuery"
            :model-value="activeModel"
            :items="[]"
            :searchable="true"
            :allow-custom="!isCustomProvidersDisabled()"
            :search-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_placeholder')"
            :search-no-results-title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results')"
            :search-no-results-description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results_description', { query: modelSearchQuery })"
            :search-results-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_results', { count: '{count}', total: '{total}' })"
            :custom-input-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.custom_model_placeholder')"
            :expand-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.expand')"
            :collapse-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.collapse')"
            @update:model-value="selectModel"
            @update:custom-value="updateCustomModelName"
          />
        </template>

        <!-- Using the new RadioCardManySelect component -->
        <template v-else-if="providerModels.length > 0">
          <RadioCardManySelect
            v-model:search-query="modelSearchQuery"
            :model-value="activeModel"
            :items="providerModels"
            :search-key-of="model => moduleModelSearchKey('consciousness', activeProvider, model.id)"
            :searchable="true"
            :allow-custom="!isCustomProvidersDisabled()"
            :search-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_placeholder')"
            :search-no-results-title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results')"
            :search-no-results-description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results_description', { query: modelSearchQuery })"
            :search-results-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_results', { count: '{count}', total: '{total}' })"
            :custom-input-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.custom_model_placeholder')"
            :expand-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.expand')"
            :collapse-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.collapse')"
            expanded-class="mb-12"
            @update:model-value="selectModel"
            @update:custom-value="updateCustomModelName"
          />
        </template>
      </div>
    </div>

    <!-- Provider doesn't support model listing -->
    <div v-else-if="!isCustomProvidersDisabled() && activeProvider && !supportsModelListing">
      <div class="flex flex-col gap-4">
        <div>
          <h2
            :class="[
              'text-lg',
              'text-neutral-500',
              'md:text-2xl',
              'dark:text-neutral-400',
            ]"
          >
            {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title') }}
          </h2>
          <div class="text-neutral-400 dark:text-neutral-500">
            <span>{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.subtitle') }}</span>
          </div>
        </div>

        <Alert tone="info" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.not_supported')">
          {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.not_supported_description') }}
        </Alert>

        <!-- Manual model input for providers without model listing -->
        <div v-if="!isCustomProvidersDisabled()" class="mt-2">
          <label
            :class="[
              'mb-1',
              'block',
              'text-sm font-medium',
            ]"
          >
            {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_name') }}
          </label>
          <input
            v-model="activeModel" type="text"
            :class="[
              'w-full',
              'border border-neutral-300 rounded',
              'bg-white',
              'px-3 py-2',
              'dark:border-neutral-700 dark:bg-neutral-900',
            ]"
            :placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_placeholder')"
          >
        </div>
      </div>
    </div>

    <section
      v-if="activeProvider && activeModel"
      :class="['flex', 'flex-col', 'gap-4', 'border-t', 'border-neutral-200', 'pt-4', 'dark:border-neutral-800']"
    >
      <h2 :class="['text-lg', 'text-neutral-500', 'md:text-2xl', 'dark:text-neutral-400']">
        {{ t('settings.pages.modules.consciousness.sections.section.model-options.title') }}
      </h2>

      <div
        v-if="activeModelUsesProviderReasoningDefault"
        :class="['flex', 'flex-col', 'gap-1']"
      >
        <span class="text-sm font-medium">
          {{ t('settings.pages.modules.consciousness.sections.section.model-options.thinking.label') }}
        </span>
        <span :class="['text-xs', 'text-neutral-500', 'dark:text-neutral-400']">
          {{ t('settings.pages.modules.consciousness.sections.section.model-options.thinking.provider-default-description') }}
        </span>
      </div>
      <div
        v-else-if="!reasoning.choices.length"
        :class="['flex', 'flex-col', 'gap-1']"
      >
        <span class="text-sm font-medium">
          {{ t('settings.pages.modules.consciousness.sections.section.model-options.thinking.label') }}
        </span>
        <span :class="['text-xs', 'text-neutral-500', 'dark:text-neutral-400']">
          {{ t('settings.pages.modules.consciousness.sections.section.model-options.thinking.no-control-description') }}
        </span>
      </div>
      <FieldSelect
        v-else
        :model-value="shownReasoning"
        :label="t('settings.pages.modules.consciousness.sections.section.model-options.thinking.label')"
        :description="activeModelRequiresReasoning
          ? t('settings.pages.modules.consciousness.sections.section.model-options.thinking.required-description')
          : t('settings.pages.modules.consciousness.sections.section.model-options.thinking.description')"
        :options="reasoningOptions"
        @update:model-value="updateReasoning"
      />
    </section>
  </SettingsCard>

  <SettingsCard v-if="activeProvider" class="mt-4">
    <div :class="['flex flex-col gap-4']">
      <FieldCheckbox
        :model-value="temperatureEnabled"
        :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.temperature_enabled')"
        :description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.sampling_override_description')"
        @update:model-value="updateTemperatureEnabled"
      />
      <FieldRange
        v-if="temperatureEnabled"
        v-model="temperature"
        :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.temperature_label')"
        :description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.temperature_description')"
        :min="0"
        :max="2"
        :step="0.1"
        :format-value="value => value.toFixed(1)"
      />
      <FieldCheckbox
        :model-value="topPEnabled"
        :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.top_p_enabled')"
        :description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.sampling_override_description')"
        @update:model-value="updateTopPEnabled"
      />
      <FieldRange
        v-if="topPEnabled"
        v-model="topP"
        :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.top_p_label')"
        :description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.top_p_description')"
        :min="0"
        :max="1"
        :step="0.1"
        :format-value="value => value.toFixed(1)"
      />
    </div>
  </SettingsCard>

  <div
    v-motion
    :class="[
      'pointer-events-none',
      'fixed bottom-0 right--5 top-[calc(100dvh-15rem)] z--1',
      'size-60',
      'flex items-center justify-center',
      'text-neutral-200/50',
      'dark:text-neutral-600/20',
    ]"

    :initial="{ scale: 0.9, opacity: 0, x: 20 }"
    :enter="{ scale: 1, opacity: 1, x: 0 }"
    :duration="500"
  >
    <div class="i-solar:ghost-bold-duotone text-60" />
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.consciousness.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
