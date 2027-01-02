<script setup lang="ts">
import type { SyncSwitches } from '../../../../composables/use-sync-choice'
import type { SyncCategory } from '../../../../stores/sync-preferences'

import { Collapsible, FieldCheckbox } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { isMainSwitchOn, switchesForMainSwitch } from '../../../../composables/use-sync-choice'
import { syncCategories } from '../../../../stores/sync-preferences'

const props = defineProps<{
  /** The label of the main switch. The sign-in and the dialog after a sign-in word it differently. */
  title: string
}>()

const switches = defineModel<SyncSwitches>({ required: true })

const { t } = useI18n()

const anyOn = computed({
  get: () => isMainSwitchOn(switches.value),
  set: (on: boolean) => {
    switches.value = switchesForMainSwitch(on)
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
