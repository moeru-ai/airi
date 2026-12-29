<script setup lang="ts">
import type { ServerForm } from '../mcp-config'

import { Button, FieldInput, FieldKeyValues, FieldSelect, GhostButton } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

defineEmits<{ remove: [] }>()

const model = defineModel<ServerForm>({ required: true })

const { t } = useI18n()

const transportOptions = computed(() => [
  { label: t('settings.pages.modules.mcp-server.fields.transport.stdio'), value: 'stdio' as const },
  { label: t('settings.pages.modules.mcp-server.fields.transport.http'), value: 'http' as const },
])
</script>

<template>
  <div class="flex flex-col gap-4">
    <FieldInput
      v-model="model.identifier"
      :label="t('settings.pages.modules.mcp-server.fields.identifier.label')"
      :description="t('settings.pages.modules.mcp-server.fields.identifier.description')"
      :placeholder="t('settings.pages.modules.mcp-server.fields.identifier.placeholder')"
      required
    />
    <FieldSelect
      v-model="model.transport"
      :label="t('settings.pages.modules.mcp-server.fields.transport.label')"
      :description="t('settings.pages.modules.mcp-server.fields.transport.description')"
      :options="transportOptions"
    />

    <FieldInput
      v-if="model.transport === 'http'"
      v-model="model.url"
      :label="t('settings.pages.modules.mcp-server.fields.url.label')"
      :description="t('settings.pages.modules.mcp-server.fields.url.description')"
      :placeholder="t('settings.pages.modules.mcp-server.fields.url.placeholder')"
      input-class="font-mono"
      required
    />
    <template v-else>
      <FieldInput
        v-model="model.command"
        :label="t('settings.pages.modules.mcp-server.fields.command.label')"
        :description="t('settings.pages.modules.mcp-server.fields.command.description')"
        :placeholder="t('settings.pages.modules.mcp-server.fields.command.placeholder')"
        required
      />
      <FieldInput
        v-model="model.argsText"
        :single-line="false"
        :label="t('settings.pages.modules.mcp-server.fields.args.label')"
        :description="t('settings.pages.modules.mcp-server.fields.args.description')"
        :placeholder="t('settings.pages.modules.mcp-server.fields.args.placeholder')"
        input-class="font-mono"
      />
      <FieldInput
        v-model="model.cwd"
        :label="t('settings.pages.modules.mcp-server.fields.cwd.label')"
        :description="t('settings.pages.modules.mcp-server.fields.cwd.description')"
        :placeholder="t('settings.pages.modules.mcp-server.fields.cwd.placeholder')"
        input-class="font-mono"
        :required="false"
      />
    </template>

    <div class="flex flex-col gap-2">
      <FieldKeyValues
        v-if="model.transport === 'http'"
        v-model="model.headerEntries"
        :label="t('settings.pages.modules.mcp-server.fields.headers.label')"
        :description="t('settings.pages.modules.mcp-server.fields.headers.description')"
        :key-placeholder="t('settings.pages.modules.mcp-server.fields.headers.key-placeholder')"
        :value-placeholder="t('settings.pages.modules.mcp-server.fields.headers.value-placeholder')"
        :required="false"
        @remove="(i) => model.headerEntries.splice(i, 1)"
      />
      <FieldKeyValues
        v-else
        v-model="model.envEntries"
        :label="t('settings.pages.modules.mcp-server.fields.env.label')"
        :description="t('settings.pages.modules.mcp-server.fields.env.description')"
        :key-placeholder="t('settings.pages.modules.mcp-server.fields.env.key-placeholder')"
        :value-placeholder="t('settings.pages.modules.mcp-server.fields.env.value-placeholder')"
        :required="false"
        @remove="(i) => model.envEntries.splice(i, 1)"
      />
      <div class="flex justify-end">
        <GhostButton
          v-if="model.transport === 'http'"
          size="sm"
          icon="i-solar:add-circle-bold-duotone" :label="t('settings.pages.modules.mcp-server.actions.add-header')"
          @click="model.headerEntries.push({ key: '', value: '' })"
        />
        <GhostButton
          v-else
          size="sm"
          icon="i-solar:add-circle-bold-duotone" :label="t('settings.pages.modules.mcp-server.actions.add-env')"
          @click="model.envEntries.push({ key: '', value: '' })"
        />
      </div>
    </div>

    <div
      :class="[
        'flex justify-end',
        'border-t border-neutral-200/70',
        'pt-2',
        'dark:border-neutral-800',
      ]"
    >
      <Button
        size="sm"
        icon="i-solar:trash-bin-2-bold-duotone" :label="t('settings.pages.modules.mcp-server.actions.remove')"
        color="red"
        variant="primary" @click="$emit('remove')"
      />
    </div>
  </div>
</template>
