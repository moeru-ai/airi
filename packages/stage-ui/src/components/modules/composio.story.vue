<script setup lang="ts">
import type { CloudComposioClient } from '../../services/composio'

import Composio from './composio.vue'

import { useAuthStore } from '../../stores/auth'
import { useComposioStore } from '../../stores/modules/composio'

function createFixtureCloudClient(available: boolean): CloudComposioClient {
  return {
    getStatus: async () => ({ available }),
    listToolkits: async () => ({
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
    }),
    initiateConnection: async toolkit => ({
      connectedAccountId: `ca_${toolkit}`,
      redirectUrl: null,
      toolkit,
    }),
    disconnectAccount: async () => {},
    searchTools: async () => ({
      success: true,
      error: null,
      tools: [],
      toolkitStatuses: [],
      guidance: [],
    }),
    executeTool: async () => ({
      resultType: 'completed',
      data: {},
      error: null,
      logId: 'story_log',
    }),
    getSettings: async () => ({ settings: null, updatedAt: null }),
    upsertSettings: async settings => ({ settings, updatedAt: '2026-12-06T09:00:00.000Z' }),
  }
}

function setupSignedOut() {
  const auth = useAuthStore()
  auth.user = null
  auth.session = null
  const store = useComposioStore()
  store.resetState()
}

function setupCloudReady() {
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const store = useComposioStore()
  store.resetState()
  store.setCloudClientForTesting(createFixtureCloudClient(true))
  store.enabled = true
  void store.checkCloudAvailability().then(() => store.refreshToolkits())
}

function setupErrorState() {
  const auth = useAuthStore()
  auth.user = { id: 'story-user', name: 'Story User', email: 'user@example.com' } as never
  auth.session = { id: 'story-session', userId: 'story-user' } as never
  const store = useComposioStore()
  store.resetState()
  store.setCloudClientForTesting({
    ...createFixtureCloudClient(true),
    listToolkits: async () => {
      throw new Error('Upstream Composio API timed out')
    },
  })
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
