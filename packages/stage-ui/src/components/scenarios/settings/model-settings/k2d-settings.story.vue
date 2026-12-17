<script setup lang="ts">
import type { K2DSnapshot } from '@proj-airi/stage-ui-k2d/settings'

import { activeDisplayModelForSettings, setActiveDisplayModelForSettings } from '@proj-airi/stage-shared/composables'
import { resolveSettings } from '@proj-airi/stage-ui-k2d/settings'
import { onMounted, onScopeDispose } from 'vue'

import K2DSettings from './k2d-settings.vue'

const file = new File([], 'sample.k2d')
const snapshot: K2DSnapshot = { defaults: resolveSettings(), layers: 9, unavailable: [] }
const sparse: K2DSnapshot = { ...snapshot, unavailable: ['hair', 'inertia', 'damping', 'cloth', 'ribbon', 'shadow', 'softness'] }
const previous = activeDisplayModelForSettings('k2d')
onMounted(() => setActiveDisplayModelForSettings('k2d', 'k2d-story'))
onScopeDispose(() => setActiveDisplayModelForSettings('k2d', previous))
</script>

<template>
  <Story title="K2D settings" group="graphics">
    <Variant id="ready" title="Ready">
      <div :class="['max-w-90 p-2']">
        <K2DSettings :file="file" :snapshot="snapshot" :locked="false" />
      </div>
    </Variant>
    <Variant id="loading" title="Loading">
      <K2DSettings :file="file" locked />
    </Variant>
    <Variant id="empty" title="No physics groups">
      <K2DSettings :file="file" :snapshot="sparse" :locked="false" />
    </Variant>
    <Variant id="invalid" title="Invalid file in Layers">
      <K2DSettings :file="file" :snapshot="snapshot" :locked="false" allow-editor />
    </Variant>
  </Story>
</template>
