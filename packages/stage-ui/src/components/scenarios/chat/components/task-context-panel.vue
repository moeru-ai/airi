<script setup lang="ts">
import type { useChatStore } from '../../../../stores/chat'

import { Alert, Button, GhostButton, Input, Select } from '@proj-airi/ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { TaskContextBusyError } from '../../../../stores/chat/task-contexts'

type Chat = ReturnType<typeof useChatStore>
type Action = 'enable' | 'disable' | 'create' | 'select' | 'pin' | `revoke:${string}`

// The composer keys the panel by session. A late result cannot clear another chat's draft or confirm a change there.
const props = defineProps<{
  sessionId: string
  state: Chat['taskContexts']
  enable: Chat['enableTaskContexts']
  disable: Chat['disableTaskContexts']
  create: Chat['createTaskContext']
  select: Chat['selectTaskContext']
  pin: Chat['pinTaskEvidence']
  revoke: Chat['revokeTaskEvidence']
}>()

const { t } = useI18n()
const name = ref('')
const pending = ref<Action>()
const busy = computed(() => pending.value !== undefined)
const failure = ref<'busy' | 'update'>()
const error = computed(() => {
  if (props.state.error)
    return t('stage.chat.task-contexts.unreadable')
  if (failure.value === 'busy')
    return t('stage.chat.task-contexts.busy')
  if (failure.value)
    return t('stage.chat.task-contexts.update-failed')
})
const confirmingOff = ref(false)
const evidenceKey = ref('')
const evidenceSource = ref('')

const tasks = computed(() => props.state.tasks.map(task => ({
  value: task.id,
  label: task.incomplete ? t('stage.chat.task-contexts.unsettled', { title: task.label }) : task.label,
  disabled: task.incomplete,
})))
const sources = computed(() => props.state.exactEvidence.candidates.map(source => ({
  value: source.id,
  label: source.preview,
})))

watch(() => props.state.selectedId, () => {
  evidenceKey.value = ''
  evidenceSource.value = ''
})

async function action(kind: Action, run: (sessionId: string) => Promise<unknown>) {
  if (busy.value)
    return false
  pending.value = kind
  failure.value = undefined
  try {
    await run(props.sessionId)
    return true
  }
  catch (cause) {
    failure.value = cause instanceof TaskContextBusyError ? 'busy' : 'update'
    return false
  }
  finally {
    pending.value = undefined
  }
}

function choose(id: string | undefined) {
  if (id && id !== props.state.selectedId)
    return action('select', session => props.select(id, session))
}

async function add() {
  const title = name.value.trim()
  if (title && await action('create', id => props.create(title, id)))
    name.value = ''
}

async function pinEvidence() {
  const key = evidenceKey.value.trim()
  const source = evidenceSource.value
  if (!key || !source)
    return
  if (await action('pin', id => props.pin(key, source, id))) {
    evidenceKey.value = ''
    evidenceSource.value = ''
  }
}

async function turnOff() {
  if (await action('disable', props.disable))
    confirmingOff.value = false
}
</script>

<template>
  <details
    v-if="props.state.available"
    :class="[
      'mb-3 max-h-[45dvh] overflow-y-auto rounded-2xl p-2 text-xs',
      'bg-neutral-50 text-neutral-800 dark:bg-neutral-900 dark:text-neutral-100',
    ]"
    data-testid="task-context-panel"
    :open="props.state.enabled || undefined"
  >
    <summary :class="['cursor-pointer font-medium']">
      {{ t('stage.chat.task-contexts.title') }}<span v-if="props.state.enabled">{{ t('stage.chat.task-contexts.on') }}</span>
    </summary>
    <p :class="['my-2 leading-relaxed', 'text-neutral-600 dark:text-neutral-400']">
      {{ t('stage.chat.task-contexts.description') }} {{ t('stage.chat.task-contexts.limits') }}
    </p>

    <Button
      v-if="!props.state.enabled"
      type="button" size="sm" color="primary"
      :loading="pending === 'enable'" :disabled="busy"
      data-testid="task-context-enable"
      @click="action('enable', props.enable)"
    >
      {{ t('stage.chat.task-contexts.enable') }}
    </Button>
    <template v-else>
      <div v-if="!props.state.error" :class="['flex flex-col gap-2']">
        <label v-if="tasks.length" data-testid="task-context-select" :class="['flex items-center gap-2']">
          <span :class="['shrink-0']">{{ t('stage.chat.task-contexts.active') }}</span>
          <Select
            size="sm" :class="['min-w-0']"
            :model-value="props.state.selectedId ?? ''"
            :options="tasks"
            :placeholder="t('stage.chat.task-contexts.choose')"
            :disabled="busy"
            @update:model-value="choose"
          >
            <template #value="{ option, placeholder }">
              <span :class="['block truncate']">{{ option?.label ?? placeholder }}</span>
            </template>
          </Select>
        </label>
        <p v-else>
          {{ t('stage.chat.task-contexts.empty') }}
        </p>

        <form :class="['flex items-center gap-2']" @submit.prevent="add">
          <Input
            v-model="name" variant="primary-dimmed" :class="['min-w-0']"
            :aria-label="t('stage.chat.task-contexts.name')"
            :placeholder="t('stage.chat.task-contexts.name')"
            :disabled="busy" maxlength="80" data-testid="task-context-name"
          />
          <Button
            type="submit" size="sm" color="primary"
            :loading="pending === 'create'" :disabled="busy || !name.trim()"
            data-testid="task-context-create"
          >
            {{ t('stage.chat.task-contexts.create') }}
          </Button>
        </form>

        <details v-if="props.state.selectedId" data-testid="task-exact-references">
          <summary :class="['cursor-pointer']">
            {{ t('stage.chat.task-contexts.exact-title') }}
          </summary>
          <p :class="['my-2 leading-relaxed', 'text-neutral-600 dark:text-neutral-400']">
            {{ t('stage.chat.task-contexts.exact-help') }}
          </p>
          <form v-if="sources.length" :class="['flex flex-col gap-2']" @submit.prevent="pinEvidence">
            <label data-testid="task-evidence-source">
              <span :class="['sr-only']">{{ t('stage.chat.task-contexts.exact-source') }}</span>
              <Select
                v-model="evidenceSource" size="sm"
                :options="sources" :disabled="busy"
                :placeholder="t('stage.chat.task-contexts.exact-source')"
              >
                <template #value="{ option, placeholder }">
                  <span :class="['block truncate']">{{ option?.label ?? placeholder }}</span>
                </template>
              </Select>
            </label>
            <div :class="['flex items-center gap-2']">
              <Input
                v-model="evidenceKey" variant="primary-dimmed" :class="['min-w-0']"
                :aria-label="t('stage.chat.task-contexts.exact-key')"
                :placeholder="t('stage.chat.task-contexts.exact-key')"
                :disabled="busy" maxlength="48" data-testid="task-evidence-key"
              />
              <Button
                type="submit" size="sm" color="primary"
                data-testid="task-evidence-pin" :loading="pending === 'pin'"
                :disabled="busy || !evidenceKey.trim() || !evidenceSource"
              >
                {{ t('stage.chat.task-contexts.exact-pin') }}
              </Button>
            </div>
          </form>
          <p v-else>
            {{ t('stage.chat.task-contexts.exact-empty') }}
          </p>
          <ul v-if="props.state.exactEvidence.references.length" :class="['mt-2 flex flex-col gap-1']">
            <li v-for="record in props.state.exactEvidence.references" :key="record.key" :class="['flex items-center justify-between gap-2']">
              <span :class="['min-w-0 break-words']">{{ record.key }}</span>
              <GhostButton
                v-if="record.active"
                type="button" size="sm"
                data-testid="task-evidence-revoke"
                :loading="pending === `revoke:${record.key}`" :disabled="busy"
                @click="action(`revoke:${record.key}`, id => props.revoke(record.key, id))"
              >
                {{ t('stage.chat.task-contexts.exact-revoke') }}
              </GhostButton>
              <span v-else>{{ t('stage.chat.task-contexts.exact-revoked') }}</span>
            </li>
          </ul>
        </details>
      </div>

      <GhostButton v-if="!confirmingOff" type="button" size="sm" :class="['mt-2']" :disabled="busy" @click="confirmingOff = true">
        {{ t('stage.chat.task-contexts.turn-off-prompt') }}
      </GhostButton>
      <Alert v-else :class="['mt-2']" tone="warning" actions-placement="bottom">
        {{ t('stage.chat.task-contexts.turn-off-warning') }}
        <template #actions>
          <Button type="button" size="sm" color="amber" variant="primary" :loading="pending === 'disable'" :disabled="busy" data-testid="task-context-disable" @click="turnOff">
            {{ t('stage.chat.task-contexts.turn-off') }}
          </Button>
          <Button type="button" size="sm" :disabled="busy" @click="confirmingOff = false">
            {{ t('stage.chat.task-contexts.cancel') }}
          </Button>
        </template>
      </Alert>
    </template>

    <Alert v-if="error" :class="['mt-2']" tone="danger" live="assertive">
      {{ error }}
    </Alert>
  </details>
</template>
