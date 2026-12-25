<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import WindowRouterLink from '../../WindowRouterLink.vue'
import LoadingComponent from './loading-component.vue'

import { useResourcesStore } from '../../../stores/resources'

const { t } = useI18n()

const { resources, pendingResources, atLeastOneLoading } = storeToRefs(useResourcesStore())

function moduleTitle(name: string) {
  switch (name) {
    case 'beat_sync': return t('settings.pages.modules.beat_sync.title')
    case 'artistry': return t('settings.pages.modules.artistry.title')
    case 'consciousness': return t('settings.pages.modules.consciousness.title')
    case 'gaming-factorio': return t('settings.pages.modules.gaming-factorio.title')
    case 'gaming-minecraft': return t('settings.pages.modules.gaming-minecraft.title')
    case 'hearing': return t('settings.pages.modules.hearing.title')
    case 'memory-short-term': return t('settings.pages.modules.memory-short-term.title')
    case 'messaging-discord': return t('settings.pages.modules.messaging-discord.title')
    case 'messaging-photon': return t('settings.pages.modules.messaging-photon.title')
    case 'speech': return t('settings.pages.modules.speech.title')
    case 'vision': return t('settings.pages.modules.vision.title')
    case 'stickers': return t('settings.pages.modules.stickers.title')
    case 'home-assistant': return t('settings.pages.modules.home-assistant.title')
    case 'tool-cards': return t('settings.pages.modules.tool-cards.title')
    case 'web-search': return t('settings.pages.modules.web-search.title')
    case 'mcp-server': return t('settings.pages.modules.mcp-server.title')
    default: return name
  }
}

const totalProgress = computed(() => {
  return Array
    .from(resources.value.values())
    .reduce((acc, module) => {
      return acc + Array
        .from(module.value.components.values())
        .reduce((acc, component) => {
          return acc + Array
            .from(component.files.values())
            .reduce((acc, file) => acc + file.progress, 0)
        }, 0)
    }, 0)
})
</script>

<template>
  <div class="flex flex-col gap-3">
    <div>
      <div
        v-if="atLeastOneLoading"
        :class="[
          'flex items-center gap-2',
          'text-sm text-orange-600',
          'dark:text-orange-400',
        ]"
      >
        <div class="i-solar:danger-triangle-bold-duotone" />
        <div class="text-nowrap">
          Some modules haven't been available yet...
        </div>
      </div>
      <div
        v-else
        :class="[
          'flex items-center gap-2',
          'text-sm text-green-600',
          'dark:text-green-400',
        ]"
      >
        <div class="i-solar:check-circle-bold-duotone" />
        <div class="text-nowrap">
          All modules are ready!
        </div>
      </div>
      <ul class="ml-4 mt-3">
        <li v-for="[moduleName, module] in resources" :key="moduleName">
          <WindowRouterLink :to="`/settings/modules/${moduleName}`" label="settings">
            <div class="flex items-center gap-1">
              <div class="flex items-center gap-1">
                <div class="i-solar:microphone-3-bold-duotone text-neutral-500 dark:text-neutral-400" />
                <span class="decoration-underline decoration-dashed">{{ moduleTitle(moduleName) }}</span>
              </div>
              <div v-if="module.value.reason" class="text-nowrap text-neutral-500 dark:text-neutral-400">
                {{ module.value.reason }}
              </div>
            </div>
          </WindowRouterLink>
        </li>
      </ul>
    </div>
    <div
      :class="[
        'flex items-center gap-2',
        'text-sm',
      ]"
    >
      <div v-if="totalProgress < 100" class="i-svg-spinners:pulse-ring" />
      <div v-else class="i-solar:check-circle-bold-duotone text-neutral-500 dark:text-neutral-400" />
      <div v-if="Array(pendingResources.values()).length > 0">
        Preparing resources...
      </div>
    </div>
    <div
      v-if="Array(pendingResources.values()).length > 0"
      :class="[
        'max-h-[calc(50dvh)] max-w-100% w-full',
        'flex flex-col gap-2',
        'overflow-x-hidden overflow-y-scroll',
        'scrollbar-none',
      ]"
    >
      <div v-for="[moduleName, module] in pendingResources" :key="moduleName" class="flex flex-col gap-2">
        <div v-for="[componentName, component] in module.value.components" :key="componentName" class="flex flex-col gap-2">
          <LoadingComponent :component="component" />
        </div>
      </div>
    </div>
  </div>
</template>
