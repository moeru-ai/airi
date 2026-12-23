<script setup lang="ts">
import type { ComposioFilterId } from '../../libs/composio-catalog'
import type { ComposioToolkitRecord } from '../../services/composio'

import { translateMetadata } from '@proj-airi/i18n'
import { Alert, Button, GhostButton, SettingsCard, Skeleton } from '@proj-airi/ui'
import { useEventListener, usePreferredReducedMotion } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { COMPOSIO_FILTER_OPTIONS, describeComposioToolkit } from '../../libs/composio-catalog'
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
const activeCategory = ref<ComposioFilterId>('all')
const onlyConnected = ref(false)
const authNotice = ref<string | null>(null)
const pendingDisconnectSlug = ref<string | null>(null)
const awaitingOAuthReturn = ref(false)

const searchInput = useTemplateRef<HTMLInputElement>('searchInput')
const searchButtonWrap = useTemplateRef<HTMLElement>('searchButtonWrap')

const presentedToolkits = computed(() => {
  return toolkits.value.map(item => ({
    item,
    meta: describeComposioToolkit(item.slug),
  }))
})

const visibleToolkits = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return presentedToolkits.value.filter(({ item, meta }) => {
    if (onlyConnected.value && !item.isConnected)
      return false
    if (query) {
      const desc = meta.descriptionKey ? translateMetadata(t, meta.descriptionKey).toLowerCase() : ''
      return item.slug.includes(query)
        || item.name.toLowerCase().includes(query)
        || desc.includes(query)
    }
    if (activeCategory.value === 'all')
      return true
    if (activeCategory.value === 'popular')
      return meta.popular
    return meta.category === activeCategory.value
  })
})

const skeletonAnimation = computed(() => reducedMotion.value === 'reduce' ? 'none' : 'wave')
const showInitialSkeleton = computed(() => loading.value && !loaded.value && toolkits.value.length === 0)

function descriptionOf(item: ComposioToolkitRecord, descriptionKey?: string): string {
  if (descriptionKey)
    return translateMetadata(t, descriptionKey)
  return t('settings.pages.modules.composio.apps.generic-description', { name: item.name })
}

function colorIconClassOf(iconColor?: string, invertInDark?: boolean): string | undefined {
  if (!iconColor)
    return undefined
  return invertInDark ? `${iconColor} dark:invert` : iconColor
}

function selectCategory(category: ComposioFilterId) {
  onlyConnected.value = false
  activeCategory.value = category
}

function openSearch() {
  searchOpen.value = true
  void nextTick(() => searchInput.value?.focus())
}

function closeSearch() {
  searchQuery.value = ''
  searchOpen.value = false
  void nextTick(() => searchButtonWrap.value?.querySelector('button')?.focus())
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
    connectedOnly: onlyConnected.value ? true : undefined,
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
  if (connectedToolkits.value.length === 0)
    onlyConnected.value = false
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
  <div :class="['flex flex-col gap-4 pb-8']">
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
        :tone="configured ? 'success' : 'info'"
        :title="configured
          ? t('settings.pages.modules.composio.configured', { count: connectedToolkits.length })
          : t('settings.pages.modules.composio.summary-empty')"
        actions-placement="end"
      >
        {{ t('settings.pages.modules.composio.summary-sync-note') }}
        <template v-if="connectedToolkits.length > 0" #actions>
          <GhostButton
            size="sm"
            :active="onlyConnected"
            :aria-pressed="onlyConnected"
            @click="onlyConnected = !onlyConnected"
          >
            {{ t('settings.pages.modules.composio.apps.filter-connected-count', { count: connectedToolkits.length }) }}
          </GhostButton>
        </template>
      </Alert>

      <!-- Category filter bar with quiet inline search -->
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
            <GhostButton
              size="sm"
              icon="i-solar:close-circle-linear"
              :aria-label="t('settings.pages.modules.composio.apps.clear-search')"
              @click="closeSearch"
            />
          </div>
        </template>
        <template v-else>
          <div :class="['flex flex-wrap items-center gap-1']" role="tablist" :aria-label="t('settings.pages.modules.composio.apps.title')">
            <GhostButton
              v-for="option in COMPOSIO_FILTER_OPTIONS"
              :key="option.id"
              size="sm"
              :active="!onlyConnected && activeCategory === option.id"
              :aria-pressed="!onlyConnected && activeCategory === option.id"
              @click="selectCategory(option.id)"
            >
              {{ translateMetadata(t, option.labelKey) }}
            </GhostButton>
          </div>

          <div ref="searchButtonWrap" :class="['flex items-center gap-1']">
            <GhostButton
              size="sm"
              icon="i-solar:magnifer-linear"
              :aria-label="t('settings.pages.modules.composio.apps.search-action')"
              :title="t('settings.pages.modules.composio.apps.search-action')"
              @click="openSearch"
            />
            <GhostButton
              size="sm"
              icon="i-solar:refresh-linear"
              :loading="loading"
              :aria-label="t('settings.pages.modules.composio.apps.refresh')"
              :title="t('settings.pages.modules.composio.apps.refresh')"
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
        <template #actions>
          <Button
            variant="secondary"
            size="sm"
            :label="t('settings.pages.modules.composio.apps.retry')"
            @click="handleRefresh"
          />
        </template>
      </Alert>

      <!-- Loading skeleton matching the 2-column app catalog grid -->
      <div v-if="showInitialSkeleton" :class="['grid grid-cols-1 gap-3 sm:grid-cols-2']">
        <div
          v-for="idx in 4"
          :key="idx"
          :class="['flex flex-col overflow-hidden rounded-xl border-2 border-neutral-100 bg-neutral-50 dark:border-neutral-800/25 dark:bg-neutral-800']"
        >
          <div :class="['flex items-center justify-between gap-4 rounded-lg bg-white p-4 dark:bg-neutral-900']">
            <div :class="['flex flex-1 flex-col gap-1.5']">
              <Skeleton :animation="skeletonAnimation" :class="['h-4 w-28 rounded']" />
              <Skeleton :animation="skeletonAnimation" :class="['h-3 w-full rounded']" />
              <Skeleton :animation="skeletonAnimation" :class="['h-3 w-4/5 rounded']" />
            </div>
            <Skeleton :animation="skeletonAnimation" :class="['size-10 shrink-0 rounded-lg']" />
          </div>
          <div :class="['flex items-center justify-between gap-2 px-4 py-2.5']">
            <Skeleton :animation="skeletonAnimation" :class="['h-3.5 w-24 rounded-full']" />
            <Skeleton :animation="skeletonAnimation" :class="['h-7 w-18 rounded-lg']" />
          </div>
        </div>
      </div>

      <!-- Empty state -->
      <div
        v-else-if="visibleToolkits.length === 0"
        :class="['rounded-xl bg-neutral-50 px-4 py-8 text-center text-sm text-neutral-500 dark:bg-neutral-900/60 dark:text-neutral-400']"
      >
        {{ onlyConnected && !searchQuery
          ? t('settings.pages.modules.composio.apps.empty-connected')
          : t('settings.pages.modules.composio.apps.empty-no-results') }}
      </div>

      <!-- 2-column app catalog grid -->
      <div v-else :class="['grid grid-cols-1 gap-3 sm:grid-cols-2']">
        <div
          v-for="{ item, meta } in visibleToolkits"
          :key="item.slug"
          :class="[
            'flex h-full w-full flex-col overflow-hidden rounded-xl',
            'border-2 border-neutral-100 bg-neutral-50 dark:border-neutral-800/25 dark:bg-neutral-800',
          ]"
        >
          <div :class="['flex w-full flex-1 items-center gap-4 rounded-lg bg-white p-4 text-left dark:bg-neutral-900']">
            <div :class="['min-w-0 flex-1']">
              <div :class="['text-base font-medium text-neutral-900 dark:text-neutral-100']">
                {{ item.name }}
              </div>
              <div :class="['mt-0.5 text-sm leading-snug text-neutral-500 dark:text-neutral-400']">
                {{ descriptionOf(item, meta.descriptionKey) }}
              </div>
            </div>
            <div
              v-if="meta.iconColor"
              :class="['size-10 shrink-0', colorIconClassOf(meta.iconColor, meta.invertInDark)]"
              aria-hidden="true"
            />
            <div
              v-else-if="meta.icon"
              :class="['size-10 shrink-0 text-neutral-500 dark:text-neutral-400', meta.icon]"
              aria-hidden="true"
            />
            <img
              v-else-if="item.logo"
              :src="item.logo"
              :alt="item.name"
              :class="['size-10 shrink-0 object-contain']"
            >
            <div
              v-else
              :class="['i-solar:widget-add-bold-duotone size-10 shrink-0 text-neutral-500 dark:text-neutral-400']"
              aria-hidden="true"
            />
          </div>

          <div :class="['flex items-center gap-2 px-4 py-2.5']">
            <div
              v-if="item.isConnected"
              :class="['size-3.5 shrink-0 rounded-full bg-green-500']"
              aria-hidden="true"
            />
            <div
              v-else
              :class="['size-3.5 shrink-0 rounded-full border-2 border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900']"
              aria-hidden="true"
            />
            <span
              :class="[
                'min-w-0 flex-1 truncate text-xs',
                item.isConnected
                  ? 'font-medium text-neutral-700 dark:text-neutral-200'
                  : 'text-neutral-400 dark:text-neutral-500',
              ]"
            >
              {{ item.isConnected
                ? t('settings.pages.modules.composio.apps.connected')
                : t('settings.pages.modules.composio.apps.not-connected') }}
            </span>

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
              :icon="pendingDisconnectSlug === item.slug ? 'i-solar:trash-bin-trash-bold' : undefined"
              :class="pendingDisconnectSlug === item.slug ? '!text-red-600 dark:!text-red-400 font-semibold' : ''"
              :label="pendingDisconnectSlug === item.slug
                ? t('settings.pages.modules.composio.apps.confirm-disconnect')
                : t('settings.pages.modules.composio.apps.disconnect')"
              @click="handleDisconnectClick(item.slug)"
            />
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
