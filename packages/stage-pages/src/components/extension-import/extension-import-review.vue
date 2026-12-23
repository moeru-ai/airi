<script setup lang="ts">
import type { ExtensionDirectoryImportPlan } from '@proj-airi/stage-shared/plugin-host'

import { formatBytes } from '@proj-airi/stage-ui/libs/inference'
import { Button, GhostButton } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

/** What the host found in an Extension folder, for the owner to confirm before the import. */
const props = defineProps<{
  plan: ExtensionDirectoryImportPlan
  loading?: boolean
}>()

const emit = defineEmits<{
  (e: 'confirm'): void
  (e: 'cancel'): void
}>()

const { t } = useI18n()
/** The strings of the import belong to the developer page of the extension host, which shows the import. */

const entrypoints = computed(() => Object.entries(props.plan.entrypoints).filter((entry): entry is [string, string] => Boolean(entry[1])))
</script>

<template>
  <section :class="['flex flex-col gap-3', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900', 'p-4']">
    <div :class="['flex items-start gap-3']">
      <span :class="['i-mingcute:folder-open-line', 'mt-0.5 shrink-0 text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
      <div :class="['min-w-0']">
        <div :class="['text-sm font-medium']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.title') }}
        </div>
        <div :class="['font-mono text-xs', 'text-neutral-600 dark:text-neutral-300']">
          {{ plan.extensionId }} · {{ plan.version }}
        </div>
        <p :class="['m-0 mt-1 text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.description') }}
        </p>
      </div>
    </div>

    <dl :class="['m-0 grid gap-3', 'rounded-lg', 'bg-white dark:bg-neutral-950/60', 'p-3', 'text-sm', 'md:grid-cols-2']">
      <div :class="['min-w-0']">
        <dt :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.source') }}
        </dt>
        <dd :class="['m-0 mt-1 break-all font-mono text-xs']">
          {{ plan.sourcePath }}
        </dd>
      </div>
      <div>
        <dt :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.runtimes') }}
        </dt>
        <dd :class="['m-0 mt-1']">
          {{ plan.runtimes.join(', ') }}
        </dd>
      </div>
      <div :class="['min-w-0']">
        <dt :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.entrypoints') }}
        </dt>
        <dd :class="['m-0 mt-1 grid gap-1']">
          <div v-for="[runtime, entrypoint] in entrypoints" :key="runtime" :class="['break-all font-mono text-xs']">
            {{ runtime }} · {{ entrypoint }}
          </div>
        </dd>
      </div>
      <div>
        <dt :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.package-size') }}
        </dt>
        <dd :class="['m-0 mt-1']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.package-size-value', { fileCount: plan.fileCount, totalBytes: formatBytes(plan.totalBytes) }) }}
        </dd>
      </div>
    </dl>

    <div :class="['grid gap-3', 'lg:grid-cols-2']">
      <div :class="['rounded-lg', 'bg-white dark:bg-neutral-950/60', 'p-3']">
        <div :class="['mb-2 text-sm font-medium']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.permissions') }}
        </div>
        <p v-if="plan.permissions.length === 0" :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.no-permissions') }}
        </p>
        <ul v-else :class="['m-0 grid gap-2 p-0 list-none']">
          <li v-for="permission in plan.permissions" :key="`${permission.area}:${permission.key}`" :class="['text-xs']">
            <span :class="['font-mono']">{{ permission.area }} · {{ permission.key }}</span>
            <span :class="['ms-2', 'text-neutral-500 dark:text-neutral-400']">{{ permission.actions.join(', ') }}</span>
          </li>
        </ul>
      </div>

      <div :class="['rounded-lg', 'bg-white dark:bg-neutral-950/60', 'p-3']">
        <div :class="['mb-2 text-sm font-medium']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.kits') }}
        </div>
        <p v-if="plan.kits.length === 0" :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.no-kits') }}
        </p>
        <ul v-else :class="['m-0 grid gap-2 p-0 list-none']">
          <li v-for="kit in plan.kits" :key="`${kit.direction}:${kit.id}`" :class="['text-xs']">
            <span :class="['font-mono']">{{ kit.direction }} · {{ kit.id }}@{{ kit.version }}</span>
            <span v-if="kit.exposure" :class="['ms-2', 'text-neutral-500 dark:text-neutral-400']">{{ kit.exposure }}</span>
          </li>
        </ul>
      </div>
    </div>

    <div :class="['flex flex-wrap justify-end gap-2']">
      <GhostButton size="sm" :label="t('settings.pages.system.sections.section.developer.sections.section.plugin-host.actions.cancel-import')" :disabled="loading" @click="emit('cancel')" />
      <Button size="sm" :label="t('settings.pages.system.sections.section.developer.sections.section.plugin-host.actions.confirm-import')" icon="i-mingcute:download-2-line" :loading="loading" @click="emit('confirm')" />
    </div>
  </section>
</template>
