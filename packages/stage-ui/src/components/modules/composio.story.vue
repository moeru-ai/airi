<script setup lang="ts">
import Composio from './composio.vue'

import { COMPOSIO_FLAG } from '../../libs/feature-flags'
import { useAuthStore } from '../../stores/auth'
import { useFeatureFlagsStore } from '../../stores/feature-flags'
import { useComposioStore } from '../../stores/modules/composio'

const originalFetch = globalThis.fetch.bind(globalThis)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function installComposioFetchFixture(options: {
  available: boolean
  records?: Array<{
    slug: string
    name: string
    logo: string | null
    isNoAuth: boolean
    isConnected: boolean
    connectedAccountId: string | null
    connectionStatus: string | null
  }>
  listError?: string
}) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const { pathname } = new URL(url, window.location.origin)

    if (pathname.endsWith('/v1/feature-flags')) {
      return jsonResponse({
        flags: [{ key: COMPOSIO_FLAG.key, mode: 'cloud-controlled', source: 'account' }],
      })
    }
    if (pathname.endsWith('/api/v1/composio/status')) {
      return jsonResponse({ available: options.available })
    }
    if (pathname.endsWith('/api/v1/composio/toolkits')) {
      if (options.listError)
        return jsonResponse({ message: options.listError }, 502)

      return jsonResponse({
        records: options.records ?? [],
        nextCursor: null,
        totalPages: 1,
      })
    }

    return originalFetch(input, init)
  }
}

function setupSignedOut() {
  globalThis.fetch = originalFetch
  const auth = useAuthStore()
  auth.user = null
  auth.session = null
  useComposioStore().resetState()
}

function setupConnectedReady() {
  installComposioFetchFixture({
    available: true,
    records: [
      {
        slug: 'gmail',
        name: 'Gmail',
        logo: null,
        isNoAuth: false,
        isConnected: true,
        connectedAccountId: 'ca_cloud_gmail',
        connectionStatus: 'ACTIVE',
      },
      {
        slug: 'googlecalendar',
        name: 'Google Calendar',
        logo: null,
        isNoAuth: false,
        isConnected: false,
        connectedAccountId: null,
        connectionStatus: null,
      },
    ],
  })
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const featureFlags = useFeatureFlagsStore()
  const store = useComposioStore()
  store.resetState()
  void featureFlags.refresh().then(() => store.refreshToolkits())
}

function setupEmptyApps() {
  installComposioFetchFixture({
    available: true,
    records: [],
  })
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const featureFlags = useFeatureFlagsStore()
  const store = useComposioStore()
  store.resetState()
  void featureFlags.refresh().then(() => store.refreshToolkits())
}

function setupErrorState() {
  installComposioFetchFixture({
    available: true,
    listError: 'Upstream Composio API timed out',
  })
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const featureFlags = useFeatureFlagsStore()
  const store = useComposioStore()
  store.resetState()
  void featureFlags.refresh().then(() => store.refreshToolkits())
}
</script>

<template>
  <Story title="Modules / Composio" group="modules" :layout="{ type: 'grid', width: 760 }">
    <Variant title="Signed out" :setup-app="setupSignedOut">
      <div :class="['max-w-2xl p-4']">
        <Composio />
      </div>
    </Variant>
    <Variant title="Signed in (Connected)" :setup-app="setupConnectedReady">
      <div :class="['max-w-2xl p-4']">
        <Composio />
      </div>
    </Variant>
    <Variant title="Signed in (Empty)" :setup-app="setupEmptyApps">
      <div :class="['max-w-2xl p-4']">
        <Composio />
      </div>
    </Variant>
    <Variant title="Error state" :setup-app="setupErrorState">
      <div :class="['max-w-2xl p-4']">
        <Composio />
      </div>
    </Variant>
  </Story>
</template>
