<script setup lang="ts">
import type { ComposioSource, MergedComposioToolkit } from '../../services/composio-merge'

import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { Alert, Button, FieldCheckbox, FieldInput, FieldSelect, SettingsCard, Skeleton } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { COMPOSIO_CONNECT_MCP_URL } from '../../services/composio'
import { useAuthStore } from '../../stores/auth'
import { useComposioStore } from '../../stores/modules/composio'

const { t } = useI18n()
const authStore = useAuthStore()
const composioStore = useComposioStore()
const reducedMotion = usePreferredReducedMotion()

const {
  enabled,
  preferredSource,
  localApiKey,
  localBaseUrl,
  cloudAvailable,
  loading,
  error,
  cloudError,
  localError,
  busyToolkits,
  hasLocalConfig,
  hasCloudConfig,
  configured,
  toolkits,
  migrationCandidates,
} = storeToRefs(composioStore)

const isDesktop = isStageTamagotchi()
const searchQuery = ref('')
const filterMode = ref<'all' | 'connected'>('all')
const authNotice = ref<string | null>(null)
const pendingDisconnectKey = ref<string | null>(null)

const preferredSourceOptions = computed(() => [
  { label: t('settings.pages.modules.composio.source.cloud'), value: 'cloud' },
  { label: t('settings.pages.modules.composio.source.local'), value: 'local' },
])

const visibleToolkits = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return toolkits.value.filter((item) => {
    if (filterMode.value === 'connected' && item.activeSource === null)
      return false
    if (!query)
      return true
    return item.slug.includes(query) || item.name.toLowerCase().includes(query)
  })
})

const skeletonAnimation = computed(() => reducedMotion.value === 'reduce' ? 'none' : 'wave')

function disconnectKey(slug: string, source: ComposioSource): string {
  return `${slug}:${source}`
}

async function handleRefresh() {
  authNotice.value = null
  pendingDisconnectKey.value = null
  await composioStore.refreshToolkits({
    search: searchQuery.value.trim() || undefined,
    connectedOnly: filterMode.value === 'connected' ? true : undefined,
  })
}

async function handleConnect(slug: string, source: ComposioSource) {
  pendingDisconnectKey.value = null
  const result = await composioStore.connectToolkit(slug, source)
  if (result.redirectUrl && typeof window !== 'undefined') {
    window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
    authNotice.value = t('settings.pages.modules.composio.apps.open-auth-popup')
  }
}

async function handleMigrate(slug: string) {
  pendingDisconnectKey.value = null
  const result = await composioStore.migrateToolkitToCloud(slug)
  if (result.redirectUrl && typeof window !== 'undefined') {
    window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
    authNotice.value = t('settings.pages.modules.composio.apps.open-auth-popup')
  }
}

async function handleDisconnectClick(slug: string, source: ComposioSource) {
  const key = disconnectKey(slug, source)
  if (pendingDisconnectKey.value !== key) {
    pendingDisconnectKey.value = key
    return
  }

  pendingDisconnectKey.value = null
  await composioStore.disconnectToolkit(slug, source)
}

function sourceBadgeLabel(item: MergedComposioToolkit): string | null {
  if (item.hasBothConnections)
    return t('settings.pages.modules.composio.source.both')
  if (item.cloud?.isConnected)
    return t('settings.pages.modules.composio.source.cloud')
  if (item.local?.isConnected)
    return t('settings.pages.modules.composio.source.local')
  return null
}

onMounted(() => {
  if (hasCloudConfig.value || hasLocalConfig.value)
    void composioStore.refreshToolkits()
})
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <SettingsCard>
      <FieldCheckbox
        v-model="enabled"
        :label="t('settings.pages.modules.composio.enable')"
        :description="t('settings.pages.modules.composio.enable-description')"
      />

      <FieldSelect
        v-if="hasCloudConfig && hasLocalConfig"
        v-model="preferredSource"
        :label="t('settings.pages.modules.composio.preferred-source')"
        :description="t('settings.pages.modules.composio.preferred-source-description')"
        :options="preferredSourceOptions"
      />

      <Alert
        v-if="configured"
        tone="success"
        :title="t('settings.pages.modules.composio.configured')"
      />
    </SettingsCard>

    <SettingsCard>
      <div :class="['flex items-center justify-between gap-2']">
        <div :class="['flex items-center gap-2']">
          <div :class="['i-solar:cloud-bold-duotone text-lg text-primary-500']" />
          <h3 :class="['text-base font-medium text-neutral-900 dark:text-neutral-100']">
            {{ t('settings.pages.modules.composio.cloud.title') }}
          </h3>
        </div>
      </div>

      <Alert
        v-if="!authStore.isAuthenticated"
        tone="info"
        :title="t('settings.pages.modules.composio.cloud.signed-out')"
      />
      <Alert
        v-else-if="cloudAvailable"
        tone="success"
        :title="t('settings.pages.modules.composio.cloud.ready')"
      />
      <Alert
        v-else
        tone="warning"
        :title="t('settings.pages.modules.composio.cloud.unavailable')"
      />

      <Alert
        v-if="cloudError"
        tone="danger"
        :title="cloudError"
      />
    </SettingsCard>

    <SettingsCard>
      <div :class="['flex items-center gap-2']">
        <div :class="['i-solar:key-minimalistic-bold-duotone text-lg text-neutral-600 dark:text-neutral-300']" />
        <div :class="['flex flex-col gap-0.5']">
          <h3 :class="['text-base font-medium text-neutral-900 dark:text-neutral-100']">
            {{ t('settings.pages.modules.composio.local.title') }}
          </h3>
          <p :class="['text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.modules.composio.local.description') }}
          </p>
        </div>
      </div>

      <FieldInput
        v-model="localApiKey"
        type="password"
        :label="t('settings.pages.modules.composio.local.api-key')"
        :placeholder="t('settings.pages.modules.composio.local.api-key-placeholder')"
      />

      <FieldInput
        v-model="localBaseUrl"
        :label="t('settings.pages.modules.composio.local.base-url')"
        :placeholder="t('settings.pages.modules.composio.local.base-url-placeholder')"
      />

      <p
        v-if="isDesktop"
        :class="['text-xs text-neutral-500 dark:text-neutral-400']"
      >
        {{ t('settings.pages.modules.composio.local.mcp-hint', { url: COMPOSIO_CONNECT_MCP_URL }) }}
      </p>

      <Alert
        v-if="localError"
        tone="danger"
        :title="localError"
      />
    </SettingsCard>

    <SettingsCard v-if="migrationCandidates.length > 0">
      <div :class="['flex flex-col gap-1']">
        <div :class="['flex items-center gap-2']">
          <div :class="['i-solar:cloud-upload-bold-duotone text-lg text-primary-500']" />
          <h3 :class="['text-base font-medium text-neutral-900 dark:text-neutral-100']">
            {{ t('settings.pages.modules.composio.migration.title') }}
          </h3>
        </div>
        <p :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.modules.composio.migration.description') }}
        </p>
      </div>

      <div :class="['flex flex-col gap-2']">
        <div
          v-for="candidate in migrationCandidates"
          :key="candidate.slug"
          :class="[
            'flex items-center justify-between gap-3 rounded-xl px-3 py-2.5',
            'bg-neutral-100/80 dark:bg-neutral-800/70',
          ]"
        >
          <div :class="['flex items-center gap-2.5 min-w-0']">
            <img
              v-if="candidate.logo"
              :src="candidate.logo"
              :alt="candidate.name"
              :class="['h-6 w-6 rounded-md object-contain shrink-0']"
            >
            <div
              v-else
              :class="['i-solar:widget-add-bold-duotone h-6 w-6 text-neutral-500 shrink-0']"
            />
            <span :class="['truncate text-sm font-medium text-neutral-900 dark:text-neutral-100']">
              {{ candidate.name }}
            </span>
          </div>
          <Button
            size="sm"
            color="primary"
            variant="secondary"
            :loading="Boolean(busyToolkits[candidate.slug])"
            @click="handleMigrate(candidate.slug)"
          >
            {{ t('settings.pages.modules.composio.migration.action') }}
          </Button>
        </div>
      </div>
    </SettingsCard>

    <SettingsCard>
      <div :class="['flex flex-wrap items-center justify-between gap-2']">
        <div :class="['flex items-center gap-2']">
          <div :class="['i-solar:widget-add-bold-duotone text-lg text-primary-500']" />
          <h3 :class="['text-base font-medium text-neutral-900 dark:text-neutral-100']">
            {{ t('settings.pages.modules.composio.apps.title') }}
          </h3>
        </div>

        <div :class="['flex items-center gap-2']">
          <Button
            size="sm"
            :variant="filterMode === 'all' ? 'primary' : 'secondary'"
            @click="filterMode = 'all'"
          >
            {{ t('settings.pages.modules.composio.apps.filter-all') }}
          </Button>
          <Button
            size="sm"
            :variant="filterMode === 'connected' ? 'primary' : 'secondary'"
            @click="filterMode = 'connected'"
          >
            {{ t('settings.pages.modules.composio.apps.filter-connected') }}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            :loading="loading"
            :disabled="!hasCloudConfig && !hasLocalConfig"
            @click="handleRefresh"
          >
            <div :class="['i-solar:refresh-linear text-base']" />
            <span>{{ t('settings.pages.modules.composio.apps.refresh') }}</span>
          </Button>
        </div>
      </div>

      <div
        v-if="hasCloudConfig || hasLocalConfig"
        :class="[
          'flex items-center gap-2 rounded-xl px-3 py-2',
          'bg-neutral-100/80 dark:bg-neutral-800/70',
          'focus-within:ring-2 focus-within:ring-primary-500/40',
        ]"
      >
        <div :class="['i-solar:magnifer-linear text-base text-neutral-500 shrink-0']" />
        <input
          v-model="searchQuery"
          type="text"
          :placeholder="t('settings.pages.modules.composio.apps.search-placeholder')"
          :class="[
            'w-full bg-transparent text-sm outline-none',
            'text-neutral-900 placeholder:text-neutral-400',
            'dark:text-neutral-100 dark:placeholder:text-neutral-500',
          ]"
          @keydown.esc="searchQuery = ''"
          @keydown.enter="handleRefresh"
        >
        <button
          v-if="searchQuery"
          type="button"
          :aria-label="t('settings.pages.modules.composio.apps.clear-search')"
          :class="[
            'flex items-center justify-center rounded-md p-1',
            'text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-700/70',
          ]"
          @click="searchQuery = ''"
        >
          <div :class="['i-solar:close-circle-linear text-base']" />
        </button>
      </div>

      <Alert
        v-if="authNotice"
        tone="info"
        live="polite"
        :title="authNotice"
        dismissible
        @dismiss="authNotice = null"
      />

      <Alert
        v-if="error"
        tone="danger"
        :title="error"
      >
        <template #actions>
          <Button
            size="sm"
            variant="secondary"
            @click="handleRefresh"
          >
            {{ t('settings.pages.modules.composio.apps.retry') }}
          </Button>
        </template>
      </Alert>

      <div
        v-if="loading && visibleToolkits.length === 0"
        :class="['flex flex-col gap-2']"
      >
        <div
          v-for="row in 4"
          :key="row"
          :class="[
            'flex items-center justify-between gap-3 rounded-xl px-3 py-3',
            'bg-neutral-100/70 dark:bg-neutral-800/50',
          ]"
        >
          <div :class="['flex items-center gap-3']">
            <Skeleton :animation="skeletonAnimation" :class="['h-7 w-7 rounded-lg']" />
            <div :class="['flex flex-col gap-1.5']">
              <Skeleton :animation="skeletonAnimation" :class="['h-3.5 w-28 rounded']" />
              <Skeleton :animation="skeletonAnimation" :class="['h-3 w-20 rounded']" />
            </div>
          </div>
          <Skeleton :animation="skeletonAnimation" :class="['h-8 w-24 rounded-lg']" />
        </div>
      </div>

      <div
        v-else-if="!hasCloudConfig && !hasLocalConfig"
        :class="[
          'rounded-xl px-4 py-6 text-center text-sm',
          'bg-neutral-100/70 text-neutral-500',
          'dark:bg-neutral-800/50 dark:text-neutral-400',
        ]"
      >
        {{ t('settings.pages.modules.composio.apps.empty-unconfigured') }}
      </div>

      <div
        v-else-if="visibleToolkits.length === 0"
        :class="[
          'rounded-xl px-4 py-6 text-center text-sm',
          'bg-neutral-100/70 text-neutral-500',
          'dark:bg-neutral-800/50 dark:text-neutral-400',
        ]"
      >
        {{ t('settings.pages.modules.composio.apps.empty-no-results') }}
      </div>

      <div
        v-else
        :class="['flex flex-col gap-2']"
      >
        <div
          v-for="item in visibleToolkits"
          :key="item.slug"
          :class="[
            'flex flex-wrap items-center justify-between gap-3 rounded-xl px-3 py-2.5',
            'bg-neutral-100/70 hover:bg-neutral-100',
            'dark:bg-neutral-800/50 dark:hover:bg-neutral-800/80',
            'transition-colors',
          ]"
        >
          <div :class="['flex items-center gap-3 min-w-0']">
            <img
              v-if="item.logo"
              :src="item.logo"
              :alt="item.name"
              :class="['h-7 w-7 rounded-lg object-contain shrink-0']"
            >
            <div
              v-else
              :class="['i-solar:widget-add-bold-duotone h-7 w-7 text-neutral-500 shrink-0']"
            />
            <div :class="['flex flex-col min-w-0']">
              <div :class="['flex items-center gap-2']">
                <span :class="['truncate text-sm font-medium text-neutral-900 dark:text-neutral-100']">
                  {{ item.name }}
                </span>
                <span
                  v-if="sourceBadgeLabel(item)"
                  :class="[
                    'rounded-full px-2 py-0.5 text-xs',
                    'bg-primary-500/12 text-primary-700 dark:bg-primary-400/15 dark:text-primary-200',
                  ]"
                >
                  {{ sourceBadgeLabel(item) }}
                </span>
              </div>
              <span :class="['font-mono text-xs text-neutral-500 dark:text-neutral-400']">
                {{ item.slug }}
              </span>
            </div>
          </div>

          <div :class="['flex flex-wrap items-center gap-2']">
            <template v-if="item.hasBothConnections">
              <Button
                size="sm"
                :variant="item.activeSource === 'cloud' ? 'primary' : 'secondary'"
                @click="composioStore.setToolkitSourceOverride(item.slug, 'cloud')"
              >
                {{ t('settings.pages.modules.composio.source.cloud') }}
              </Button>
              <Button
                size="sm"
                :variant="item.activeSource === 'local' ? 'primary' : 'secondary'"
                @click="composioStore.setToolkitSourceOverride(item.slug, 'local')"
              >
                {{ t('settings.pages.modules.composio.source.local') }}
              </Button>
            </template>

            <Button
              v-if="item.activeSource !== null"
              size="sm"
              variant="secondary"
              @click="composioStore.toggleToolkitDisabled(item.slug)"
            >
              {{ item.disabled
                ? t('settings.pages.modules.composio.apps.disabled-for-chat')
                : t('settings.pages.modules.composio.apps.enable-for-chat') }}
            </Button>

            <Button
              v-if="hasCloudConfig && !item.cloud?.isConnected && !item.isNoAuth"
              size="sm"
              color="primary"
              variant="secondary"
              :loading="Boolean(busyToolkits[item.slug])"
              @click="handleConnect(item.slug, 'cloud')"
            >
              {{ t('settings.pages.modules.composio.apps.connect-cloud') }}
            </Button>

            <Button
              v-if="hasLocalConfig && !item.local?.isConnected && !item.isNoAuth"
              size="sm"
              variant="secondary"
              :loading="Boolean(busyToolkits[item.slug])"
              @click="handleConnect(item.slug, 'local')"
            >
              {{ t('settings.pages.modules.composio.apps.connect-local') }}
            </Button>

            <Button
              v-if="item.activeSource && !item.isNoAuth"
              size="sm"
              variant="secondary"
              :loading="Boolean(busyToolkits[item.slug])"
              @click="handleDisconnectClick(item.slug, item.activeSource)"
            >
              <div
                :class="[
                  pendingDisconnectKey === disconnectKey(item.slug, item.activeSource)
                    ? 'i-solar:link-broken-minimalistic-bold text-red-600 dark:text-red-400'
                    : 'i-solar:link-broken-minimalistic-linear',
                  'text-base',
                ]"
              />
              <span
                :class="[
                  pendingDisconnectKey === disconnectKey(item.slug, item.activeSource)
                    ? 'font-semibold text-red-600 dark:text-red-400'
                    : '',
                ]"
              >
                {{ pendingDisconnectKey === disconnectKey(item.slug, item.activeSource)
                  ? t('settings.pages.modules.composio.apps.confirm-disconnect')
                  : t('settings.pages.modules.composio.apps.disconnect') }}
              </span>
            </Button>
          </div>
        </div>
      </div>
    </SettingsCard>
  </div>
</template>
