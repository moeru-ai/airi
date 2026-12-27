<script setup lang="ts">
import { isFluxPurchaseDisabled } from '@proj-airi/stage-shared'
import {
  ProviderBasicSettings,
  ProviderGenerationSettings,
  ProviderSettingsContainer,
  ProviderSettingsLayout,
} from '@proj-airi/stage-ui/components'
import { selectProviderMetadata } from '@proj-airi/stage-ui/libs'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Callout } from '@proj-airi/ui'
import { computedAsync } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

const router = useRouter()
const { t } = useI18n()
const authStore = useAuthStore()
const providersStore = useProviderStore()
const { isAuthenticated, credits, needsLogin } = storeToRefs(authStore)

const providerId = 'official-provider'
const providerMetadata = computedAsync(() => selectProviderMetadata(providersStore.getProviderDefinition(providerId), t, { id: providerId }))
const fluxPurchaseDisabled = isFluxPurchaseDisabled()

function handleLogin() {
  needsLogin.value = true
}
</script>

<template>
  <ProviderSettingsLayout
    v-if="providerMetadata"
    :provider-name="providerMetadata?.localizedName"
    :provider-icon-color="providerMetadata?.iconColor"
    :on-back="() => router.back()"
  >
    <ProviderSettingsContainer>
      <div v-if="!isAuthenticated" class="flex flex-col gap-4">
        <Callout theme="primary">
          <template #label>
            {{ t('settings.dialogs.onboarding.official.title') }}
          </template>
          <div class="flex flex-col gap-3">
            <p>{{ t('settings.dialogs.onboarding.loginPrompt') }}</p>
            <button
              type="button"
              :class="[
                'w-fit',
                'rounded-lg',
                'bg-primary-500',
                'px-4 py-2',
                'text-white',
                'transition-colors',
                'active:scale-95',
                'hover:bg-primary-600',
              ]"
              @click="handleLogin"
            >
              {{ t('settings.dialogs.onboarding.loginAction') }}
            </button>
          </div>
        </Callout>
      </div>

      <div v-else class="flex flex-col gap-6">
        <ProviderBasicSettings
          :title="t('settings.pages.providers.common.section.basic.title')"
          :description="t('settings.pages.providers.common.section.basic.description')"
        >
          <ProviderGenerationSettings :provider-id="providerId" />
        </ProviderBasicSettings>

        <div
          :class="[
            'rounded-xl',
            'bg-neutral-100/50 backdrop-blur-sm',
            'p-6',
            'dark:bg-neutral-800/50',
          ]"
        >
          <div class="flex items-center justify-between">
            <div class="flex flex-col gap-1">
              <span
                :class="[
                  'text-sm text-neutral-500 font-medium tracking-wider uppercase',
                  'dark:text-neutral-400',
                ]"
              >
                {{ t('settings.dialogs.onboarding.flux') }}
              </span>
              <span
                :class="[
                  'text-3xl text-primary-600 font-bold',
                  'dark:text-primary-400',
                ]"
              >
                {{ credits }}
              </span>
            </div>
            <button
              v-if="!fluxPurchaseDisabled"
              type="button"
              :class="[
                'rounded-full',
                'bg-primary-500/10',
                'px-6 py-2',
                'text-sm text-primary-600 font-semibold',
                'transition-all',
                'dark:bg-primary-400/10 dark:text-primary-400',
                'hover:bg-primary-500 hover:text-white',
                'dark:hover:bg-primary-400 dark:hover:text-neutral-900',
              ]"
              @click="router.push('/settings/flux')"
            >
              {{ t('settings.dialogs.onboarding.buyFlux') }}
            </button>
          </div>
        </div>

        <div
          :class="[
            'border border-neutral-200/50 rounded-xl',
            'p-4',
            'dark:border-neutral-700/50',
          ]"
        >
          <div class="flex items-center gap-3">
            <div
              :class="[
                'h-2 w-2',
                'animate-pulse',
                'rounded-full',
                'bg-green-500',
              ]"
            />
            <span class="text-sm text-neutral-600 dark:text-neutral-300">
              {{ t('settings.pages.providers.provider.common.status.valid') }}
            </span>
          </div>
        </div>
      </div>
    </ProviderSettingsContainer>
  </ProviderSettingsLayout>
  <div v-else class="p-8 text-center text-neutral-500">
    {{ t('settings.pages.providers.provider.common.unavailable') }}
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  stageTransition:
    name: slide
</route>
