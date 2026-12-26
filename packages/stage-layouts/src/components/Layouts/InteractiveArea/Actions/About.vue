<script setup lang="ts">
import { isStageCapacitor, isStageTamagotchi } from '@proj-airi/stage-shared'
import { AboutContent, AboutDialog } from '@proj-airi/stage-ui/components'
import { useBuildInfo } from '@proj-airi/stage-ui/composables'
import { useI18n } from 'vue-i18n'

defineProps<{
  /** Lets a parent menu provide the trigger. @default false */
  hideTrigger?: boolean
}>()

const { t } = useI18n()

const show = defineModel<boolean>({ default: false })
const buildInfo = useBuildInfo()

const edition = isStageTamagotchi()
  ? t('base.edition.desktop')
  : isStageCapacitor()
    ? t('base.edition.mobile')
    : t('base.edition.web')
</script>

<template>
  <button
    v-if="!hideTrigger"
    :title="t('stage.mobile-tools.about')"
    :class="[
      'w-fit p-2',
      'flex justify-center md:items-center self-end',
      'border-2 border-solid border-neutral-100/60 dark:border-neutral-800/30',
      'bg-neutral-50/70 dark:bg-neutral-800/70',
      'backdrop-blur-md',
      'rounded-xl',
    ]"
    @click="show = !show"
  >
    <div
      :class="[
        'i-solar:info-circle-outline',
        'size-5',
        'text-neutral-500',
        'dark:text-neutral-400',
      ]"
    />
  </button>
  <AboutDialog v-model="show">
    <AboutContent :subtitle="edition" :build-info="buildInfo" />
  </AboutDialog>
</template>
