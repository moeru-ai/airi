<script setup lang="ts">
import type { SourcesOptions } from 'electron'

import { useHostScreenCapture } from '@proj-airi/stage-host-context'
import { Alert, Button } from '@proj-airi/ui'
import { useWindowFocus } from '@vueuse/core'
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { onMounted, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  sourcesOptions: SourcesOptions
}>()

const emit = defineEmits<{
  permissionGranted: []
}>()

const sourcesOptions = toRef(props, 'sourcesOptions')

const hasPermissions = ref(false)
const showDialog = ref(false)

const { t } = useI18n()
const {
  getSources,
  setSource,
  resetSource,
  selectWithSource,
  checkMacOSPermission,
  requestMacOSPermission,
  isSupported,
} = useHostScreenCapture(sourcesOptions)

const focused = useWindowFocus()

async function checkPermissions() {
  if (!isSupported)
    return

  if (window.platform === 'darwin') {
    const status = await checkMacOSPermission()
    hasPermissions.value = status === 'granted'
  }
  else {
    hasPermissions.value = true
  }
  if (!hasPermissions.value) {
    showDialog.value = true
  }
}

async function requestPermission() {
  if (!isSupported)
    return

  if (window.platform === 'darwin') {
    await requestMacOSPermission()
  }
}

onMounted(async () => {
  await checkPermissions()
})

watch(focused, async (isFocused) => {
  if (isFocused) {
    await checkPermissions()
  }
})

watch(hasPermissions, (nextHasPermissions, previousHasPermissions) => {
  if (nextHasPermissions && !previousHasPermissions) {
    emit('permissionGranted')
  }
})
</script>

<template>
  <Alert v-if="!isSupported" tone="warning" title="Screen capture unavailable">
    The Kirie host does not provide the Electron screen capture API.
  </Alert>

  <template v-else>
    <slot
      v-bind="{
        getSources,
        setSource,
        resetSource,
        selectWithSource,
        hasPermissions,
        checkPermissions,
        requestPermission,
      }"
    />

    <DialogRoot :open="showDialog">
      <DialogPortal>
        <DialogOverlay
          :class="[
            'fixed inset-0 z-9999',
            'bg-black/50 backdrop-blur-sm',
            'data-[state=closed]:animate-fadeOut data-[state=open]:animate-fadeIn',
          ]"
        />
        <DialogContent
          :class="[
            'fixed left-1/2 top-1/2 z-9999',
            'max-h-full max-w-2xl w-[92dvw]',
            'flex flex-col items-start gap-4',
            'transform -translate-x-1/2 -translate-y-1/2',
            'overflow-y-scroll',
            'rounded-2xl outline-none',
            'bg-white shadow-xl backdrop-blur-md',
            'p-6',
            'scrollbar-none data-[state=closed]:animate-contentHide',
            'data-[state=open]:animate-contentShow',
            'dark:bg-neutral-900',
          ]"
        >
          <DialogTitle class="m-0 text-lg font-semibold">
            {{ t('tamagotchi.settings.screen-capture.permissions-prompt.title') }}
          </DialogTitle>

          <DialogDescription>
            {{ t('tamagotchi.settings.screen-capture.permissions-prompt.description') }}

            <ol
              :class="[
                'mt-4 pl-5',
                'list-decimal',
                'text-sm',
              ]"
            >
              <li class="mb-1">
                {{ t('tamagotchi.settings.screen-capture.permissions-prompt.instructions.step-1') }}
              </li>
              <li>
                {{ t('tamagotchi.settings.screen-capture.permissions-prompt.instructions.step-2') }}
                <br>
                <span class="text-neutral-500">
                  {{ t('tamagotchi.settings.screen-capture.permissions-prompt.instructions.step-2-note') }}
                </span>
              </li>
            </ol>
          </DialogDescription>

          <div
            :class="[
              'mt-4',
              'w-full',
              'flex flex-row justify-end gap-2',
            ]"
          >
            <Button @click="showDialog = false">
              {{ t('tamagotchi.settings.screen-capture.permissions-prompt.dismiss') }}
            </Button>
            <Button @click="requestMacOSPermission()">
              {{ t('tamagotchi.settings.screen-capture.permissions-prompt.open-preferences') }}
            </Button>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </template>
</template>
