<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { authClient, getAuthSessionBackend } from '@proj-airi/stage-ui/libs/auth'
import { authedFetch } from '@proj-airi/stage-ui/libs/auth-fetch'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { Button, FieldInput } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { readUsername, suggestUsername } from '../username'

/** The error codes of the Auth service for a handle, each with its message key. */
const ERROR_MESSAGE_KEYS = {
  USERNAME_IS_ALREADY_TAKEN: 'settings.pages.account.profile.username.error.taken',
  USERNAME_TOO_SHORT: 'settings.pages.account.profile.username.error.rules',
  USERNAME_TOO_LONG: 'settings.pages.account.profile.username.error.rules',
  INVALID_USERNAME: 'settings.pages.account.profile.username.error.rules',
  USERNAME_CHANGE_TOO_SOON: 'settings.pages.account.profile.username.error.tooSoon',
} as const

type UsernameErrorCode = keyof typeof ERROR_MESSAGE_KEYS

function messageKeyOf(code: string | undefined): string | null {
  return code && code in ERROR_MESSAGE_KEYS ? ERROR_MESSAGE_KEYS[code as UsernameErrorCode] : null
}

const refreshOn401 = { customFetchImpl: authedFetch }

const { t } = useI18n()
const authStore = useAuthStore()
const { user } = storeToRefs(authStore)

const username = computed(() => readUsername(user.value))
const draft = shallowRef('')

watch(
  () => [user.value?.id, username.value] as const,
  () => {
    draft.value = username.value ?? suggestUsername({ email: user.value?.email, name: user.value?.name })
  },
  { immediate: true },
)

const normalizedDraft = computed(() => draft.value.trim().toLowerCase())
const dirty = computed(() => normalizedDraft.value !== '' && normalizedDraft.value !== username.value)

const checking = shallowRef(false)
const saving = shallowRef(false)
const problem = shallowRef<string | null>(null)
const saved = shallowRef<string | null>(null)
/** The handle that the last check found free. Save stays off until the draft matches it. */
const availableFor = shallowRef<string | null>(null)

watchDebounced(normalizedDraft, async (value) => {
  availableFor.value = null
  problem.value = null
  if (!value || value === username.value)
    return

  checking.value = true
  try {
    const { data, error } = await authClient.isUsernameAvailable({ username: value, fetchOptions: refreshOn401 })
    // A newer draft replaced this one while the check ran.
    if (value !== normalizedDraft.value)
      return
    if (error) {
      const key = messageKeyOf(error.code)
      problem.value = key ? t(key) : (error.message ?? t('settings.pages.account.profile.username.error.fallback'))
      return
    }
    if (data?.available)
      availableFor.value = value
    else
      problem.value = t('settings.pages.account.profile.username.error.taken')
  }
  catch (error) {
    problem.value = errorMessageFrom(error) ?? t('settings.pages.account.profile.username.error.fallback')
  }
  finally {
    checking.value = false
  }
}, { debounce: 400, immediate: true })

const canSave = computed(() => dirty.value && availableFor.value === normalizedDraft.value && !saving.value)

async function handleSave(event: Event) {
  event.preventDefault()
  if (!canSave.value)
    return

  const next = normalizedDraft.value
  problem.value = null
  saved.value = null
  saving.value = true
  try {
    const { error } = await authClient.updateUser({ username: next, fetchOptions: refreshOn401 })
    if (error) {
      const key = messageKeyOf(error.code)
      problem.value = key ? t(key) : (error.message ?? t('settings.pages.account.profile.username.error.fallback'))
      return
    }
    // The session answer carries the new handle, so the field shows what the server stored.
    await authStore.fetchSession().catch(() => {})
    saved.value = t('settings.pages.account.profile.username.message.saved', { username: next })
  }
  catch (error) {
    problem.value = errorMessageFrom(error) ?? t('settings.pages.account.profile.username.error.fallback')
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <form :class="['flex flex-col gap-3 max-w-md']" @submit="handleSave">
    <FieldInput
      v-model="draft"
      type="text"
      autocomplete="username"
      :label="t('settings.pages.account.profile.username.label')"
      :description="username
        ? t('settings.pages.account.profile.username.description.change')
        : t('settings.pages.account.profile.username.description.first')"
      :placeholder="t('settings.pages.account.profile.username.placeholder')"
    />

    <div v-if="problem" :class="['text-sm text-red-500']" role="alert" aria-live="polite">
      {{ problem }}
    </div>
    <div v-else-if="saved" :class="['text-sm text-green-600 dark:text-green-400']" aria-live="polite">
      {{ saved }}
    </div>
    <div v-else-if="dirty && availableFor === normalizedDraft" :class="['text-sm text-neutral-500 dark:text-neutral-400']" aria-live="polite">
      {{ t('settings.pages.account.profile.username.message.available', { username: normalizedDraft }) }}
    </div>

    <div :class="['flex justify-start']">
      <Button
        type="submit"
        :loading="saving || checking"
        :disabled="!canSave"
        :label="username
          ? t('settings.pages.account.profile.username.action.change')
          : t('settings.pages.account.profile.username.action.set')"
      />
    </div>
  </form>
</template>
