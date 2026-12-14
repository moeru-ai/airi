<script setup lang="ts">
import type { PluginManifestSummary } from '@proj-airi/stage-shared/plugin-host'
import type { BubbleCardOwner, BubblePart } from '@proj-airi/stage-ui/libs/bubble-cards'

import { errorMessageFrom } from '@moeru/std'
import { chatBubbleCards, ChatBubblePart } from '@proj-airi/stage-ui/components'
import { usePluginHostInspectorStore } from '@proj-airi/stage-ui/stores/devtools/plugin-host-debug'
import { useStickersStore } from '@proj-airi/stage-ui/stores/modules/stickers'
import { Button, Checkbox } from '@proj-airi/ui'
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { toast } from 'vue-sonner'

import ExtensionImportReview from '../../../components/extension-import/extension-import-review.vue'

import { useExtensionImport } from '../../../components/extension-import/use-extension-import'

const { t } = useI18n()
const KEY = 'settings.pages.modules.chat-extensions'
const host = usePluginHostInspectorStore()
const stickers = useStickersStore()
const { plan, prepare, commit, cancel } = useExtensionImport()

onMounted(() => {
  if (host.isAvailable)
    void host.refreshRegistry().catch(() => {})
})

/** The kinds that the chat reads from what it stores. They show on the wall even without a card. */
const READ_KINDS = ['image', 'sticker', 'card', 'choices', 'file'] as const
const KIND_ICONS: Record<string, string> = {
  image: 'i-mingcute:pic-line',
  sticker: 'i-mingcute:emoji-line',
  card: 'i-mingcute:layout-line',
  choices: 'i-mingcute:list-check-line',
  file: 'i-mingcute:file-line',
}
/** The cards of these kinds come from the tool cards module, which turns them on and sets how often they show. */
const TOOL_CARD_KINDS = new Set(['card', 'choices'])

/** The examples of the official kinds, in the language of the owner. A card of an extension brings its own. */
const officialExamples = computed<Record<string, BubblePart | undefined>>(() => {
  const sticker = stickers.entries[0]?.assetId
  // The program writes each text as a JSON string, so a quote in a translation stays inside its value.
  const program = `root = Card([Headline(${JSON.stringify(t(`${KEY}.examples.card-headline`))}), Text(${JSON.stringify(t(`${KEY}.examples.card-body`))})], ${JSON.stringify(t(`${KEY}.examples.card-title`))}, "heart")`
  return {
    image: { id: 'example', kind: 'image', data: { src: 'gallery:builtin:cozy-tea-corner', title: t(`${KEY}.examples.image-title`) }, text: t(`${KEY}.examples.image-title`) },
    sticker: sticker ? { id: 'example', kind: 'sticker', data: { stickerId: sticker }, text: sticker } : undefined,
    card: { id: 'example', kind: 'card', data: { program, text: t(`${KEY}.examples.card-body`) }, text: t(`${KEY}.examples.card-body`) },
    choices: {
      id: 'example',
      kind: 'choices',
      data: { questions: [{ header: t(`${KEY}.examples.question-header`), question: t(`${KEY}.examples.question`), options: [1, 2, 3].map(index => ({ label: t(`${KEY}.examples.option-${index}`) })) }] },
      text: t(`${KEY}.examples.question`),
    },
    file: { id: 'example', kind: 'file', data: { name: t(`${KEY}.examples.file-name`) }, text: t(`${KEY}.examples.file-name`) },
  }
})

function sourceOf(owner: BubbleCardOwner) {
  if (owner.type === 'extension')
    return t(`${KEY}.sources.extension`, { name: owner.id })
  if (owner.type === 'recipe')
    return t(`${KEY}.sources.recipe`, { name: owner.id })
  return t(`${KEY}.sources.official`)
}

/** One tile of the wall for each kind: the read kinds first, then the kinds that cards of extensions and recipes add. */
const tiles = computed(() => {
  const registered = new Map(chatBubbleCards.kinds().map(entry => [entry.kind, entry]))
  const kinds = [...new Set<string>([...READ_KINDS, ...registered.keys()])]
  return kinds.map((kind) => {
    const entry = registered.get(kind)
    const taken = entry?.under[0]
    const official = Object.hasOwn(KIND_ICONS, kind)
    return {
      kind,
      name: official ? t(`${KEY}.kinds.${kind}`) : kind,
      icon: KIND_ICONS[kind] ?? 'i-mingcute:box-3-line',
      source: entry ? sourceOf(entry.card.owner) : t(`${KEY}.sources.text`),
      byOwner: entry && entry.card.owner.type !== 'official',
      replaced: taken ? sourceOf(taken.owner) : undefined,
      toolCards: TOOL_CARD_KINDS.has(kind),
      example: entry && entry.card.owner.type !== 'official' ? entry.card.example : officialExamples.value[kind],
      owner: entry?.card.owner,
    }
  })
})

/** What each extension added to the chat, from the card table. */
function addsOf(plugin: PluginManifestSummary) {
  const owned = chatBubbleCards.kinds().filter(entry => entry.card.owner.type === 'extension' && entry.card.owner.id === plugin.extensionId)
  const added = owned.filter(entry => entry.under.length === 0).map(entry => entry.kind)
  const replaced = owned.filter(entry => entry.under.length > 0).map(entry => entry.kind)
  return [
    added.length ? t(`${KEY}.adds`, { kinds: added.join(', ') }) : '',
    replaced.length ? t(`${KEY}.replaces`, { kinds: replaced.join(', ') }) : '',
  ].filter(Boolean).join(' · ')
}

async function setEnabled(plugin: PluginManifestSummary, enabled: boolean) {
  try {
    if (enabled)
      await host.enableAndLoad({ extensionId: plugin.extensionId, path: plugin.path })
    else
      await host.disableAndUnload({ extensionId: plugin.extensionId, path: plugin.path })
  }
  catch (error) {
    toast.error(errorMessageFrom(error) ?? t(`${KEY}.errors.${enabled ? 'enable' : 'disable'}`, { extensionId: plugin.extensionId }))
  }
}
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <p :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t(`${KEY}.page-description`) }}
    </p>

    <section v-if="host.isAvailable" :class="['flex flex-col gap-1', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900', 'p-4']">
      <div :class="['flex items-center justify-between gap-2', 'px-1 pb-1.5']">
        <span :class="['text-sm font-medium']">{{ t(`${KEY}.extensions`) }}</span>
        <Button size="sm" icon="i-mingcute:add-line" :label="t(`${KEY}.import`)" :loading="host.loading" @click="prepare" />
      </div>
      <div
        v-for="plugin in host.discoveredPlugins"
        :key="plugin.extensionId"
        :class="['flex items-center gap-3', 'rounded-lg', 'p-2']"
      >
        <span
          :class="[
            'size-8.5 shrink-0 grid place-items-center rounded-lg text-lg',
            'bg-white dark:bg-neutral-800',
            plugin.enabled ? 'text-primary-500 dark:text-primary-400' : 'text-neutral-400 dark:text-neutral-500',
          ]"
        >
          <span :class="['i-mingcute:puzzled-line']" aria-hidden="true" />
        </span>
        <div :class="['min-w-0 flex-1']">
          <div :class="['truncate font-mono text-sm']">
            {{ plugin.extensionId }}
          </div>
          <div v-if="addsOf(plugin)" :class="['truncate text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ addsOf(plugin) }}
          </div>
        </div>
        <Checkbox
          :model-value="plugin.enabled"
          :disabled="host.loading"
          :aria-label="t(`${KEY}.enable`, { extensionId: plugin.extensionId })"
          @update:model-value="value => setEnabled(plugin, value)"
        />
      </div>
      <p v-if="host.discoveredPlugins.length === 0" :class="['m-0 px-1 text-sm', 'text-neutral-500 dark:text-neutral-400']">
        {{ t(`${KEY}.no-extensions`) }}
      </p>
    </section>

    <ExtensionImportReview v-if="plan" :plan="plan" :loading="host.loading" @confirm="commit" @cancel="cancel" />

    <p :class="['m-0 text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t(`${KEY}.examples-description`) }}
    </p>

    <div :class="['columns-1 gap-3 sm:columns-2']">
      <section
        v-for="tile in tiles"
        :key="tile.kind"
        :aria-label="tile.name"
        :class="['mb-3 break-inside-avoid', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-800', 'px-3 pt-3']"
      >
        <div :class="['flex items-center gap-1.5', 'pb-2.5', 'text-sm font-medium']">
          <span :class="[tile.icon, 'shrink-0 text-base', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          <span :class="['shrink-0']">{{ tile.name }}</span>
          <span v-if="tile.name !== tile.kind" :class="['min-w-0 truncate font-mono text-[11px] font-normal', 'text-neutral-500 dark:text-neutral-400']">{{ tile.kind }}</span>
          <span
            :class="[
              'ms-auto shrink-0 rounded-md px-1.5 text-[11px] leading-[18px]',
              tile.byOwner ? 'bg-primary-50 text-primary-700 dark:bg-primary-950/60 dark:text-primary-200' : 'bg-neutral-400/15 text-neutral-600 dark:text-neutral-300',
            ]"
          >{{ tile.source }}</span>
        </div>
        <p v-if="tile.replaced" :class="['m-0 -mt-1 mb-2 flex items-center gap-1 text-xs', 'text-neutral-500 dark:text-neutral-400']">
          <span :class="['i-mingcute:information-line shrink-0']" aria-hidden="true" />
          {{ t(`${KEY}.replaced`, { source: tile.replaced }) }}
        </p>
        <RouterLink
          v-if="tile.toolCards"
          to="/settings/modules/tool-cards"
          :class="['-mt-1 mb-2 block w-fit text-xs', 'text-neutral-500 hover:text-neutral-800 hover:underline dark:text-neutral-400 dark:hover:text-neutral-100']"
        >
          {{ t(`${KEY}.set-in-tool-cards`) }}
        </RouterLink>
        <div :class="['pb-3']">
          <ChatBubblePart v-if="tile.example" :part="tile.example" :place="{ partId: tile.example.id }" />
        </div>
      </section>
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.chat-extensions.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
