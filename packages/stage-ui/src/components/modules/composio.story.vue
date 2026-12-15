<script setup lang="ts">
import Composio from './composio.vue'

import { useAuthStore } from '../../stores/auth'
import { useComposioStore } from '../../stores/modules/composio'

const originalFetch = globalThis.fetch.bind(globalThis)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function installComposioFetchFixture(options: { available: boolean, listError?: string }) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const { pathname } = new URL(url, window.location.origin)

    if (pathname.endsWith('/api/v1/composio/status')) {
      return jsonResponse({ available: options.available })
    }
    if (pathname.endsWith('/api/v1/composio/settings')) {
      return jsonResponse({ settings: null, updatedAt: null })
    }
    if (pathname.endsWith('/api/v1/composio/toolkits')) {
      if (options.listError)
        return jsonResponse({ error: options.listError }, 502)

      return jsonResponse({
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
  const store = useComposioStore()
  store.resetState()
}

function setupCloudReady() {
  installComposioFetchFixture({ available: true })
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const store = useComposioStore()
  store.resetState()
  store.enabled = true
  void store.checkCloudAvailability().then(() => store.refreshToolkits())
}

function setupErrorState() {
  installComposioFetchFixture({ available: true, listError: 'Upstream Composio API timed out' })
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const store = useComposioStore()
  store.resetState()
  store.enabled = true
  void store.checkCloudAvailability().then(() => store.refreshToolkits())
}
</script>

<template>
  <Story title="Modules / Composio" group="modules" :layout="{ type: 'grid', width: 760 }">
    <Variant title="Signed out (Local BYOK empty)" :setup-app="setupSignedOut">
      <div :class="['max-w-2xl p-4']">
        <Composio />
      </div>
    </Variant>
    <Variant title="Signed in (AIRI Cloud ready)" :setup-app="setupCloudReady">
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
