<script setup lang="ts">
import { syncCategories, useSyncPreferencesStore } from '@proj-airi/stage-ui/stores/sync-preferences'
import { FieldCheckbox } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import SyncStatus from './sync-status.vue'

import { syncSearchKey, syncTitle } from '../index.search'

defineProps<{ switchesOnly?: boolean }>()

const { t } = useI18n()
const syncPreferences = useSyncPreferencesStore()

const items = computed(() => syncCategories.map(category => ({
  category,
  searchKey: syncSearchKey(category),
  title: syncTitle(category, t),
  description: category === 'characters'
    ? t('settings.pages.account.sync.items.characters.description')
    : t('settings.pages.account.sync.items.settings.description'),
})))
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <header v-if="!switchesOnly" :class="['flex flex-col gap-1']">
      <h3 :class="['text-lg font-semibold']">
        {{ t('settings.pages.account.sync.title') }}
      </h3>
      <p :class="['text-sm text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.account.sync.description') }}
      </p>
    </header>

    <SyncStatus v-if="!switchesOnly" />

    <ul :class="['flex flex-col gap-2 max-w-unset md:max-w-md']">
      <li
        v-for="item in items"
        :key="item.category"
        :data-settings-search="item.searchKey"
        :class="['rounded-lg px-3 py-2', 'bg-neutral-100 dark:bg-neutral-900']"
      >
        <FieldCheckbox
          :model-value="syncPreferences.isEnabled(item.category)"
          :label="item.title"
          :description="item.description"
          @update:model-value="syncPreferences.setEnabled(item.category, $event)"
        />
      </li>
    </ul>

    <p v-if="!switchesOnly" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.account.sync.off_note') }}
    </p>
  </div>
</template>
