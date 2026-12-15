<script setup lang="ts">
import { defineComponent, h, onMounted, ref } from 'vue'

import Composio from './composio.vue'

import { COMPOSIO_FLAG } from '../../libs/feature-flags'
import { useAuthStore } from '../../stores/auth'
import { useFeatureFlagsStore } from '../../stores/feature-flags'
import { useComposioStore } from '../../stores/modules/composio'

const originalFetch = globalThis.fetch.bind(globalThis)

type StoryMode = 'signed-out' | 'connected' | 'empty' | 'error'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const CONNECTED_FIXTURE_RECORDS = [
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
  {
    slug: 'notion',
    name: 'Notion',
    logo: null,
    isNoAuth: false,
    isConnected: false,
    connectedAccountId: null,
    connectionStatus: null,
  },
  {
    slug: 'github',
    name: 'GitHub',
    logo: null,
    isNoAuth: false,
    isConnected: false,
    connectedAccountId: null,
    connectionStatus: null,
  },
  {
    slug: 'slack',
    name: 'Slack',
    logo: null,
    isNoAuth: false,
    isConnected: false,
    connectedAccountId: null,
    connectionStatus: null,
  },
  {
    slug: 'linear',
    name: 'Linear',
    logo: null,
    isNoAuth: false,
    isConnected: false,
    connectedAccountId: null,
    connectionStatus: null,
  },
]

function installComposioFetchFixture(options: {
  available: boolean
  records?: typeof CONNECTED_FIXTURE_RECORDS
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
    if (pathname.startsWith('/api/')) {
      // Stub unrelated Cloud API calls (such as auth credit checks) so the story stays offline
      // and never receives a live 401 that expires the mocked session.
      return jsonResponse({})
    }

    return originalFetch(input, init)
  }
}

const ComposioStoryHarness = defineComponent({
  name: 'ComposioStoryHarness',
  props: {
    mode: {
      type: String as () => StoryMode,
      required: true,
    },
  },
  setup(props) {
    const root = ref<HTMLElement | null>(null)
    const auth = useAuthStore()
    const featureFlags = useFeatureFlagsStore()
    const store = useComposioStore()

    onMounted(() => {
      // Histoire mounts every variant once inside `.htw-sandbox-hidden` to collect metadata.
      // Skip hidden collection mounts so sibling variants never overwrite the active fixture.
      if (root.value?.closest('.htw-sandbox-hidden'))
        return

      if (props.mode === 'signed-out') {
        globalThis.fetch = originalFetch
        auth.user = null
        auth.session = null
        store.resetState()
        return
      }

      installComposioFetchFixture({
        available: true,
        records: props.mode === 'connected' ? CONNECTED_FIXTURE_RECORDS : [],
        listError: props.mode === 'error' ? 'Upstream Composio API timed out' : undefined,
      })
      auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
      auth.session = { id: 'story-session', userId: 'story-user' } as never
      store.resetState()
      void featureFlags.refresh().then(() => store.refreshToolkits())
    })

    return () => h('div', { ref: root }, [h(Composio)])
  },
})
</script>

<template>
  <Story title="Modules / Composio" group="modules" :layout="{ type: 'single', iframe: true }">
    <Variant id="connected" title="Signed in (Connected)">
      <div :class="['max-w-3xl p-4']">
        <ComposioStoryHarness mode="connected" />
      </div>
    </Variant>
    <Variant id="signed-out" title="Signed out">
      <div :class="['max-w-3xl p-4']">
        <ComposioStoryHarness mode="signed-out" />
      </div>
    </Variant>
    <Variant id="empty" title="Signed in (Empty)">
      <div :class="['max-w-3xl p-4']">
        <ComposioStoryHarness mode="empty" />
      </div>
    </Variant>
    <Variant id="error" title="Error state">
      <div :class="['max-w-3xl p-4']">
        <ComposioStoryHarness mode="error" />
      </div>
    </Variant>
  </Story>
</template>
