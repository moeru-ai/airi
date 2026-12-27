<script setup lang="ts">
import { useHostEventaInvoke } from '@proj-airi/stage-host-context'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import ControlButtonTooltip from './control-button-tooltip.vue'
import ControlButton from './control-button.vue'

import { noticeWindowEventa } from '../../../../shared/eventa'
import { useControlsIslandStore } from '../../../stores/controls-island'

interface Props {
  iconClass?: string
  buttonStyle?: string
}

const props = withDefaults(defineProps<Props>(), {
  iconClass: 'size-5',
})

const uiStore = useControlsIslandStore()
const enabled = computed(() => uiStore.fadeOnHoverEnabled)
const { t } = useI18n()

const requestNotice = useHostEventaInvoke(noticeWindowEventa.openWindow)
const NOTICE_WINDOW_ID = 'fade-on-hover'

function setFadeOnHoverEnabled(value: boolean) {
  if (value)
    uiStore.enableFadeOnHover()
  else
    uiStore.disableFadeOnHover()
}

async function handleToggle() {
  if (enabled.value) {
    setFadeOnHoverEnabled(false)
    return
  }

  if (uiStore.dontShowItAgainNoticeFadeOnHover) {
    setFadeOnHoverEnabled(true)
    return
  }

  try {
    const acknowledged = await requestNotice({
      id: NOTICE_WINDOW_ID,
      route: '/notice/fade-on-hover',
      type: 'fade-on-hover',
    })
    if (acknowledged) {
      setFadeOnHoverEnabled(true)
    }
  }
  catch (error) {
    console.error('Failed to open fade-on-hover notice:', error)
  }
}
</script>

<template>
  <ControlButtonTooltip>
    <ControlButton
      :button-style="props.buttonStyle"
      :aria-label="enabled ? t('tamagotchi.stage.controls-island.fade-on-hover.disable') : t('tamagotchi.stage.controls-island.fade-on-hover.enable')"
      :class="{ 'border-primary-300/70 shadow-[0_10px_24px_rgba(0,0,0,0.22)]': enabled }"
      @click="handleToggle"
    >
      <Transition name="fade" mode="out-in">
        <div
          v-if="enabled"
          :class="[
            'i-ph:eye',
            'text-primary-700',
            'dark:text-primary-300',
            props.iconClass,
          ]"
        />
        <div
          v-else
          :class="[
            'i-ph:eye-slash',
            'text-neutral-800',
            'dark:text-neutral-300',
            props.iconClass,
          ]"
        />
      </Transition>
    </ControlButton>

    <template #tooltip>
      {{ enabled ? t('tamagotchi.stage.controls-island.fade-on-hover.disable') : t('tamagotchi.stage.controls-island.fade-on-hover.enable') }}
    </template>
  </ControlButtonTooltip>
</template>
