<script setup lang="ts">
import { Alert, Button, SettingsCard, Skeleton } from '@proj-airi/ui'
import { useEventListener, usePreferredReducedMotion } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { useAuthStore } from '../../stores/auth'
import { useComposioStore } from '../../stores/modules/composio'

const { t } = useI18n()
const authStore = useAuthStore()
const composioStore = useComposioStore()
const reducedMotion = usePreferredReducedMotion()

const {
  available,
  checked,
  loaded,
  loading,
  error,
  toolkits,
  connectedToolkits,
  busyToolkits,
  configured,
} = storeToRefs(composioStore)

const searchOpen = ref(false)
const searchQuery = ref('')
const filterMode = ref<'all' | 'connected'>('all')
const authNotice = ref<string | null>(null)
const pendingDisconnectSlug = ref<string | null>(null)
const awaitingOAuthReturn = ref(false)

const searchInput = useTemplateRef<HTMLInputElement>('searchInput')
const searchButton = useTemplateRef<HTMLButtonElement>('searchButton')

const visibleToolkits = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return toolkits.value.filter((item) => {
    if (filterMode.value === 'connected' && !item.isConnected)
      return false
    if (!query)
      return true
    return item.slug.includes(query) || item.name.toLowerCase().includes(query)
  })
})

const skeletonAnimation = computed(() => reducedMotion.value === 'reduce' ? 'none' : 'wave')
const showInitialSkeleton = computed(() => loading.value && !loaded.value && toolkits.value.length === 0)

function openSearch() {
  searchOpen.value = true
  void nextTick(() => searchInput.value?.focus())
}

function closeSearch() {
  searchQuery.value = ''
  searchOpen.value = false
  void nextTick(() => searchButton.value?.focus())
}

function handleSearchKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape')
    return
  event.preventDefault()
  if (searchQuery.value)
    searchQuery.value = ''
  else
    closeSearch()
}

function handleSignIn() {
  authStore.needsLogin = true
}

async function handleRefresh() {
  authNotice.value = null
  pendingDisconnectSlug.value = null
  awaitingOAuthReturn.value = false
  await composioStore.refreshToolkits({
    search: searchQuery.value.trim() || undefined,
    connectedOnly: filterMode.value === 'connected' ? true : undefined,
  })
}

async function handleConnect(slug: string) {
  pendingDisconnectSlug.value = null
  const result = await composioStore.connectToolkit(slug)
  if (result.redirectUrl && typeof window !== 'undefined') {
    window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
    authNotice.value = t('settings.pages.modules.composio.apps.open-auth-popup')
    awaitingOAuthReturn.value = true
  }
  else {
    await composioStore.refreshToolkits()
  }
}

async function handleDisconnectClick(slug: string) {
  if (pendingDisconnectSlug.value !== slug) {
    pendingDisconnectSlug.value = slug
    return
  }

  pendingDisconnectSlug.value = null
  await composioStore.disconnectToolkit(slug)
}

function refreshOnOAuthReturn() {
  if (!awaitingOAuthReturn.value || !authStore.isAuthenticated)
    return
  awaitingOAuthReturn.value = false
  authNotice.value = null
  void composioStore.refreshToolkits()
}

if (typeof window !== 'undefined') {
  useEventListener(window, 'focus', refreshOnOAuthReturn)
  useEventListener(document, 'visibilitychange', () => {
    if (document.visibilityState === 'visible')
      refreshOnOAuthReturn()
  })
}

onMounted(() => {
  if (authStore.isAuthenticated)
    void composioStore.ensureLoaded()
})
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <!-- Signed-out state -->
    <SettingsCard v-if="!authStore.isAuthenticated">
      <div :class="['flex flex-col gap-3']">
        <div :class="['flex flex-col gap-1']">
          <div :class="['text-base font-medium text-neutral-800 dark:text-neutral-100']">
            {{ t('settings.pages.modules.composio.signed-out.title') }}
          </div>
          <p :class="['text-sm text-neutral-600 dark:text-neutral-400']">
            {{ t('settings.pages.modules.composio.signed-out.description') }}
          </p>
        </div>
        <div>
          <Button
            variant="primary"
            size="sm"
            :label="t('settings.pages.modules.composio.signed-out.action')"
            @click="handleSignIn"
          />
        </div>
      </div>
    </SettingsCard>

    <!-- Server unavailable state -->
    <Alert
      v-else-if="checked && !available && !error"
      tone="info"
      :title="t('settings.pages.modules.composio.server-unavailable')"
    />

    <!-- Signed-in and available -->
    <template v-else>
      <Alert
        v-if="configured"
        tone="success"
        :title="t('settings.pages.modules.composio.configured', { count: connectedToolkits.length })"
      />

      <SettingsCard>
        <!-- Header row with quiet inline search -->
        <div :class="['flex flex-wrap items-center justify-between gap-2 min-h-8']">
          <template v-if="searchOpen">
            <div :class="['flex flex-1 items-center gap-2 rounded-lg px-2.5 py-1 bg-neutral-100 dark:bg-neutral-800/80 focus-within:ring-2 focus-within:ring-primary-500/40']">
              <div :class="['i-solar:magnifer-linear size-4 shrink-0 text-neutral-500 dark:text-neutral-400']" />
              <input
                ref="searchInput"
                v-model="searchQuery"
                type="text"
                :placeholder="t('settings.pages.modules.composio.apps.search-placeholder')"
                :class="['w-full bg-transparent text-sm text-neutral-800 dark:text-neutral-100 placeholder:text-neutral-400 outline-none']"
                @keydown="handleSearchKeydown"
              >
              <button
                type="button"
                :aria-label="t('settings.pages.modules.composio.apps.clear-search')"
                :class="['inline-flex items-center justify-center rounded-md p-1 text-neutral-500 hover:bg-neutral-200/70 dark:text-neutral-400 dark:hover:bg-neutral-700/70']"
                @click="closeSearch"
              >
                <div :class="['i-solar:close-circle-linear size-4']" />
              </button>
            </div>
          </template>
          <template v-else>
            <div :class="['flex items-center gap-2']">
              <span :class="['text-sm font-medium text-neutral-800 dark:text-neutral-100']">
                {{ t('settings.pages.modules.composio.apps.title') }}
              </span>
              <span
                v-if="connectedToolkits.length > 0"
                :class="['rounded-full px-2 py-0.5 text-xs bg-primary-500/12 text-primary-700 dark:text-primary-300']"
              >
                {{ connectedToolkits.length }}
              </span>
            </div>

            <div :class="['flex items-center gap-1.5']">
              <button
                ref="searchButton"
                type="button"
                :aria-label="t('settings.pages.modules.composio.apps.search-action')"
                :class="['inline-flex items-center justify-center rounded-lg p-1.5 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800']"
                @click="openSearch"
              >
                <div :class="['i-solar:magnifer-linear size-4']" />
              </button>
              <Button
                :variant="filterMode === 'all' ? 'primary' : 'secondary'"
                size="sm"
                :label="t('settings.pages.modules.composio.apps.filter-all')"
                @click="filterMode = 'all'"
              />
              <Button
                :variant="filterMode === 'connected' ? 'primary' : 'secondary'"
                size="sm"
                :label="t('settings.pages.modules.composio.apps.filter-connected')"
                @click="filterMode = 'connected'"
              />
              <Button
                variant="secondary"
                size="sm"
                icon="i-solar:refresh-linear"
                :loading="loading"
                :label="t('settings.pages.modules.composio.apps.refresh')"
                @click="handleRefresh"
              />
            </div>
          </template>
        </div>

        <Alert
          v-if="authNotice"
          tone="info"
          :title="authNotice"
        />

        <Alert
          v-if="error"
          tone="danger"
          :title="error"
        >
          <div :class="['mt-2']">
            <Button
              variant="secondary"
              size="sm"
              :label="t('settings.pages.modules.composio.apps.retry')"
              @click="handleRefresh"
            />
          </div>
        </Alert>

        <!-- Loading skeleton -->
        <div v-if="showInitialSkeleton" :class="['flex flex-col gap-2']">
          <div
            v-for="idx in 4"
            :key="idx"
            :class="['flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 bg-neutral-50 dark:bg-neutral-900/60']"
          >
            <div :class="['flex items-center gap-3']">
              <Skeleton :animation="skeletonAnimation" :class="['h-8 w-8 rounded-lg']" />
              <div :class="['flex flex-col gap-1.5']">
                <Skeleton :animation="skeletonAnimation" :class="['h-3.5 w-28 rounded']" />
                <Skeleton :animation="skeletonAnimation" :class="['h-3 w-16 rounded']" />
              </div>
            </div>
            <Skeleton :animation="skeletonAnimation" :class="['h-7 w-20 rounded-lg']" />
          </div>
        </div>

        <!-- Empty state -->
        <div
          v-else-if="visibleToolkits.length === 0"
          :class="['rounded-xl px-4 py-6 text-center text-sm bg-neutral-50 dark:bg-neutral-900/60 text-neutral-500 dark:text-neutral-400']"
        >
          {{ filterMode === 'connected' && !searchQuery
            ? t('settings.pages.modules.composio.apps.empty-connected')
            : t('settings.pages.modules.composio.apps.empty-no-results') }}
        </div>

        <!-- App rows -->
        <div v-else :class="['flex flex-col gap-2']">
          <div
            v-for="item in visibleToolkits"
            :key="item.slug"
            :class="[
              'flex flex-wrap items-center justify-between gap-3 rounded-xl px-3 py-2.5 transition-colors',
              item.isConnected
                ? 'bg-primary-500/8 dark:bg-primary-500/12'
                : 'bg-neutral-50 dark:bg-neutral-900/60 hover:bg-neutral-100/80 dark:hover:bg-neutral-800/70',
            ]"
          >
            <div :class="['flex items-center gap-3 min-w-0']">
              <img
                v-if="item.logo"
                :src="item.logo"
                :alt="item.name"
                :class="['h-8 w-8 rounded-lg object-contain bg-white p-1 shrink-0']"
              >
              <div
                v-else
                :class="['flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-200/70 dark:bg-neutral-800 text-neutral-500 dark:text-neutral-400']"
              >
                <div :class="['i-solar:widget-add-bold-duotone size-4']" />
              </div>

              <div :class="['flex flex-col min-w-0']">
                <div :class="['flex items-center gap-2']">
                  <span :class="['truncate text-sm font-medium text-neutral-800 dark:text-neutral-100']">
                    {{ item.name }}
                  </span>
                  <span
                    v-if="item.isConnected"
                    :class="['inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs bg-emerald-500/15 text-emerald-700 dark:text-emerald-300']"
                  >
                    <span :class="['i-solar:check-circle-bold size-3']" />
                    {{ t('settings.pages.modules.composio.apps.connected') }}
                  </span>
                </div>
                <span :class="['truncate font-mono text-xs text-neutral-500 dark:text-neutral-400']">
                  {{ item.slug }}
                </span>
              </div>
            </div>

            <div :class="['flex items-center gap-2']">
              <Button
                v-if="!item.isConnected"
                variant="primary"
                size="sm"
                :loading="Boolean(busyToolkits[item.slug])"
                :label="t('settings.pages.modules.composio.apps.connect')"
                @click="handleConnect(item.slug)"
              />
              <Button
                v-else
                variant="secondary"
                size="sm"
                :loading="Boolean(busyToolkits[item.slug])"
                :icon="pendingDisconnectSlug === item.slug ? 'i-solar:trash-bin-trash-bold' : 'i-solar:link-broken-minimalistic-linear'"
                :class="pendingDisconnectSlug === item.slug ? '!text-red-600 dark:!text-red-400 font-semibold' : ''"
                :label="pendingDisconnectSlug === item.slug
                  ? t('settings.pages.modules.composio.apps.confirm-disconnect')
                  : t('settings.pages.modules.composio.apps.disconnect')"
                @click="handleDisconnectClick(item.slug)"
              />
            </div>
          </div>
        </div>
      </SettingsCard>
    </template>
  </div>
</template>
