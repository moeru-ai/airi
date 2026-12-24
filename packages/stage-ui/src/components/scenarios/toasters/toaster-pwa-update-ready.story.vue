<script setup lang="ts">
import type { MorphIslandVariant } from '@proj-airi/ui'

import type { PWAUpdateStatus } from './types'

import { Button } from '@proj-airi/ui'
import { defineComponent, h, markRaw, onScopeDispose, ref } from 'vue'
import { toast, Toaster } from 'vue-sonner'

import ToasterPWAUpdateReady from './toaster-pwa-update-ready.vue'
import ToasterRoot from './toaster-root.vue'

import 'vue-sonner/style.css'

const STORY_TOAST_ID = 'story-pwa-update'

const simulatedStatus = ref<Exclude<PWAUpdateStatus, 'idle'>>('downloading')
const simulatedProgress = ref<number | undefined>(undefined)
const simulatedLayout = ref<'desktop' | 'mobile'>('desktop')
const simulatedIslandVariant = ref<MorphIslandVariant>('glass')
const lastEvent = ref('idle')

let simulationTimers: ReturnType<typeof setTimeout>[] = []

function clearSimulationTimers() {
  for (const timer of simulationTimers) {
    clearTimeout(timer)
  }
  simulationTimers = []
}

onScopeDispose(clearSimulationTimers)

const ReactiveStoryToast = markRaw(defineComponent({
  name: 'ReactiveStoryToast',
  setup() {
    return () => h(ToasterPWAUpdateReady, {
      id: STORY_TOAST_ID,
      status: simulatedStatus.value,
      progress: simulatedProgress.value,
      layout: simulatedLayout.value,
      islandVariant: simulatedIslandVariant.value,
      onUpdate: () => {
        lastEvent.value = 'update'
        simulatedStatus.value = 'updating'
        clearSimulationTimers()
        simulationTimers.push(setTimeout(() => {
          toast.dismiss(STORY_TOAST_ID)
          lastEvent.value = 'reloaded'
        }, 1200))
      },
      onDismiss: () => {
        lastEvent.value = 'dismiss'
        clearSimulationTimers()
        toast.dismiss(STORY_TOAST_ID)
      },
      onRetry: () => {
        lastEvent.value = 'retry'
        runLifecycleSimulation(simulatedLayout.value, false)
      },
    })
  },
}))

function popToast(layout: 'desktop' | 'mobile', variant: MorphIslandVariant = 'glass') {
  simulatedLayout.value = layout
  simulatedIslandVariant.value = variant
  toast.custom(ReactiveStoryToast, {
    id: STORY_TOAST_ID,
    duration: Number.POSITIVE_INFINITY,
    position: layout === 'mobile' ? 'top-center' : 'bottom-right',
  })
}

function runLifecycleSimulation(layout: 'desktop' | 'mobile', withDeterminateProgress: boolean, variant: MorphIslandVariant = 'glass') {
  clearSimulationTimers()
  simulatedStatus.value = 'downloading'
  simulatedProgress.value = withDeterminateProgress ? 15 : undefined
  lastEvent.value = 'downloading'
  popToast(layout, variant)

  if (withDeterminateProgress) {
    simulationTimers.push(setTimeout(() => {
      simulatedProgress.value = 52
    }, 600))
    simulationTimers.push(setTimeout(() => {
      simulatedProgress.value = 88
    }, 1200))
  }

  simulationTimers.push(setTimeout(() => {
    simulatedProgress.value = undefined
    simulatedStatus.value = 'ready'
    lastEvent.value = 'ready'
  }, 1900))
}

function showErrorSimulation(layout: 'desktop' | 'mobile') {
  clearSimulationTimers()
  simulatedProgress.value = undefined
  simulatedStatus.value = 'error'
  lastEvent.value = 'error'
  popToast(layout)
}
</script>

<template>
  <Story
    title="Toaster PWA Update Ready"
    group="widgets"
    :layout="{ type: 'grid', width: 848, height: 720 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="interactive"
      title="Interactive Lifecycle (Toast)"
    >
      <div :class="['flex flex-col gap-4 p-4']">
        <ToasterRoot @close="id => toast.dismiss(id)">
          <Toaster
            :mobile-offset="{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)', left: '16px', right: '16px' }"
          />
        </ToasterRoot>

        <div :class="['flex flex-wrap items-center gap-2']">
          <Button size="sm" color="primary" variant="primary" @click="runLifecycleSimulation('desktop', false)">
            Desktop: Download -> Ready
          </Button>
          <Button size="sm" color="primary" variant="secondary" @click="runLifecycleSimulation('desktop', true)">
            Desktop: Determinate % -> Ready
          </Button>
          <Button size="sm" color="neutral" variant="secondary" @click="showErrorSimulation('desktop')">
            Desktop: Error
          </Button>
        </div>

        <div :class="['flex flex-wrap items-center gap-2']">
          <Button size="sm" color="primary" variant="primary" @click="runLifecycleSimulation('mobile', false, 'glass')">
            Mobile Glass: Download -> Ready
          </Button>
          <Button size="sm" color="primary" variant="primary" @click="runLifecycleSimulation('mobile', false, 'liquid')">
            Mobile Liquid: Download -> Ready
          </Button>
          <Button size="sm" color="primary" variant="secondary" @click="runLifecycleSimulation('mobile', true, 'liquid')">
            Mobile Liquid: Determinate %
          </Button>
          <Button size="sm" color="neutral" variant="secondary" @click="showErrorSimulation('mobile')">
            Mobile: Error
          </Button>
        </div>

        <div :class="['font-mono text-xs text-neutral-500 dark:text-neutral-400']">
          status={{ simulatedStatus }} | layout={{ simulatedLayout }} | variant={{ simulatedIslandVariant }} | lastEvent={{ lastEvent }}
        </div>
      </div>
    </Variant>

    <Variant
      id="desktop-states"
      title="Desktop Web States"
    >
      <div :class="['flex flex-col gap-4 p-4']">
        <div :class="['flex flex-col gap-1.5']">
          <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
            Downloading (Indeterminate)
          </div>
          <ToasterPWAUpdateReady status="downloading" layout="desktop" />
        </div>

        <div :class="['flex flex-col gap-1.5']">
          <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
            Downloading (Determinate 64%)
          </div>
          <ToasterPWAUpdateReady status="downloading" :progress="64" layout="desktop" />
        </div>

        <div :class="['flex flex-col gap-1.5']">
          <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
            Ready
          </div>
          <ToasterPWAUpdateReady status="ready" layout="desktop" />
        </div>

        <div :class="['flex flex-col gap-1.5']">
          <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
            Updating
          </div>
          <ToasterPWAUpdateReady status="updating" layout="desktop" />
        </div>

        <div :class="['flex flex-col gap-1.5']">
          <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
            Error
          </div>
          <ToasterPWAUpdateReady status="error" layout="desktop" />
        </div>
      </div>
    </Variant>

    <Variant
      id="mobile-states"
      title="Mobile Web States (Glass vs Liquid)"
    >
      <div :class="['flex flex-wrap gap-6 p-4']">
        <div :class="['w-[390px] max-w-full flex flex-col gap-5 rounded-3xl bg-neutral-200/60 p-4 dark:bg-neutral-950/60']">
          <div :class="['flex flex-col gap-2.5']">
            <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
              Glass (Frosted Pill -> Card — Tap to Expand)
            </div>
            <ToasterPWAUpdateReady status="downloading" layout="mobile" island-variant="glass" />
            <ToasterPWAUpdateReady status="downloading" :progress="64" layout="mobile" island-variant="glass" />
            <ToasterPWAUpdateReady status="ready" layout="mobile" island-variant="glass" />
            <ToasterPWAUpdateReady status="updating" layout="mobile" island-variant="glass" />
            <ToasterPWAUpdateReady status="error" layout="mobile" island-variant="glass" />
          </div>

          <div :class="['flex flex-col gap-2.5']">
            <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
              Glass Expanded
            </div>
            <ToasterPWAUpdateReady status="ready" layout="mobile" island-variant="glass" :default-expanded="true" :collapse-on-outside-click="false" />
          </div>
        </div>

        <div :class="['w-[390px] max-w-full flex flex-col gap-5 rounded-3xl bg-neutral-200/60 p-4 dark:bg-neutral-950/60']">
          <div :class="['flex flex-col gap-2.5']">
            <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
              Liquid (Dark Island Pill -> Card — Tap to Expand)
            </div>
            <ToasterPWAUpdateReady status="downloading" layout="mobile" island-variant="liquid" />
            <ToasterPWAUpdateReady status="downloading" :progress="64" layout="mobile" island-variant="liquid" />
            <ToasterPWAUpdateReady status="ready" layout="mobile" island-variant="liquid" />
            <ToasterPWAUpdateReady status="updating" layout="mobile" island-variant="liquid" />
            <ToasterPWAUpdateReady status="error" layout="mobile" island-variant="liquid" />
          </div>

          <div :class="['flex flex-col gap-2.5']">
            <div :class="['text-xs font-medium text-neutral-500 dark:text-neutral-400']">
              Liquid Expanded
            </div>
            <ToasterPWAUpdateReady status="ready" layout="mobile" island-variant="liquid" :default-expanded="true" :collapse-on-outside-click="false" />
          </div>
        </div>
      </div>
    </Variant>
  </Story>
</template>
