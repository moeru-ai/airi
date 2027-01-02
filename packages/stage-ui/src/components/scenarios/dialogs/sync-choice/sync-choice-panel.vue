<script setup lang="ts">
import type { SyncCategory } from '../../../../stores/sync-preferences'

import { Collapsible, FieldCheckbox } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { syncCategories } from '../../../../stores/sync-preferences'

/** The switches that the main switch turns on. Credentials stay on the device until the user turns them on. */
const MAIN_SWITCH_ON: Readonly<Record<SyncCategory, boolean>> = {
  characters: true,
  settings: true,
  secrets: false,
}

const props = defineProps<{
  /** The label of the main switch. The sign-in and the dialog after a sign-in word it differently. */
  title: string
}>()

const switches = defineModel<Record<SyncCategory, boolean>>({ required: true })

const { t } = useI18n()

/** The main switch shows on while any kind syncs. */
const anyOn = computed({
  get: () => syncCategories.some(category => switches.value[category]),
  set: (on: boolean) => {
    switches.value = on
      ? { ...MAIN_SWITCH_ON }
      : Object.fromEntries(syncCategories.map(category => [category, false])) as Record<SyncCategory, boolean>
  },
})

function setSwitch(category: SyncCategory, on: boolean) {
  switches.value = { ...switches.value, [category]: on }
}
</script>

<template>
  <div :class="['flex flex-col', 'rounded-2xl', 'bg-neutral-100 dark:bg-neutral-800/60']">
    <div :class="['px-4 pt-3.5 pb-2']">
      <FieldCheckbox
        v-model="anyOn"
        :label="props.title"
        :description="t('settings.dialogs.onboarding.sync.description')"
      />
    </div>
    <Collapsible>
      <template #trigger="{ visible, setVisible }">
        <button
          type="button"
          :aria-expanded="visible"
          :class="[
            'flex items-center gap-1',
            'px-4 pb-3',
            'text-sm text-neutral-600 dark:text-neutral-300',
            'outline-none transition-colors duration-200',
            'hover:text-neutral-800 dark:hover:text-neutral-100',
            'focus-visible:underline',
          ]"
          @click="setVisible(!visible)"
        >
          {{ t('settings.dialogs.onboarding.sync.advanced') }}
          <div
            :class="[
              'i-solar:alt-arrow-down-line-duotone size-4',
              'transition-transform duration-200',
              visible ? 'rotate-180' : '',
            ]"
          />
        </button>
      </template>
      <div
        :class="[
          'mx-3 mb-3',
          'flex flex-col',
          'rounded-xl',
          'bg-white dark:bg-neutral-900',
          'divide-y divide-neutral-200/60 dark:divide-neutral-700/60',
        ]"
      >
        <div
          v-for="category in syncCategories"
          :key="category"
          :class="['px-3.5 py-2.5']"
        >
          <FieldCheckbox
            :model-value="switches[category]"
            :label="t(`settings.dialogs.onboarding.sync.items.${category}.title`)"
            :description="t(`settings.dialogs.onboarding.sync.items.${category}.description`)"
            @update:model-value="setSwitch(category, $event)"
          />
        </div>
      </div>
    </Collapsible>
  </div>
</template>
