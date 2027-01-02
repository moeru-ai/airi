<script setup lang="ts">
import { translateMetadata } from '@proj-airi/i18n'
import { Section } from '@proj-airi/stage-ui/components'
import { NoCharacterState } from '@proj-airi/stage-ui/components/scenarios/characters'
import { useAnalytics } from '@proj-airi/stage-ui/composables'
import { useMarketItemUpdate } from '@proj-airi/stage-ui/composables/use-market-item-update'
import { marketSourceOf, marketTermKeys } from '@proj-airi/stage-ui/libs/market-items'
import { useAiriCardStore, useBackgroundStore } from '@proj-airi/stage-ui/stores'
import { Button, Callout } from '@proj-airi/ui'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import { isSceneBackground, sceneBackgroundSearchKey } from './index.search'

const { t } = useI18n()
const { trackSceneBackgroundSet } = useAnalytics()
const backgroundStore = useBackgroundStore()
const cardStore = useAiriCardStore()
const router = useRouter()
/** The scene belongs to a character. A device without characters shows how to create one in place of the picker. */
const noCharacter = computed(() => cardStore.ready && !cardStore.activeCard)

const fileInputRef = ref<HTMLInputElement>()

const sceneEntries = computed(() => backgroundStore.availableBackgrounds.filter(isSceneBackground).map(background => ({
  ...background,
  marketSource: marketSourceOf(background.market),
})))
const marketUpdates = useMarketItemUpdate()

const activeBackgroundId = computed({
  get: () => cardStore.activeCard?.extensions?.airi?.modules?.activeBackgroundId || 'none',
  set: (val: string) => {
    if (!cardStore.activeCard)
      return
    const extension = JSON.parse(JSON.stringify(cardStore.activeCard.extensions))
    if (!extension.airi.modules)
      extension.airi.modules = {}

    extension.airi.modules.activeBackgroundId = val

    void cardStore.updateCard(cardStore.activeCardId, {
      ...cardStore.activeCard,
      extensions: extension,
    })
    trackSceneBackgroundSet({ source: 'scene_settings', cleared: val === 'none' })
  },
})

async function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // The same file can come again after its background was deleted.
  input.value = ''
  if (file)
    await backgroundStore.addBackground('scene', file, file.name)
}

function titleOf(background: { title: string, titleKey?: string }) {
  return background.titleKey ? translateMetadata(t, background.titleKey) : background.title
}

// The first press on Delete arms it as the confirmation, and a second press deletes, as on the Recipes page. A mouse that
// leaves the button disarms it, and so does a loss of focus.
const armedId = ref<string>()

function disarm(id: string) {
  if (armedId.value === id)
    armedId.value = undefined
}

function remove(id: string) {
  if (armedId.value !== id) {
    armedId.value = id
    return
  }
  armedId.value = undefined
  void backgroundStore.removeBackground(id)
}
</script>

<template>
  <div :class="['flex flex-col gap-6', 'pb-20']">
    <Callout theme="orange" :label="t('settings.pages.scene.beta_label')">
      <div>{{ t('settings.pages.scene.beta_description') }}</div>
    </Callout>

    <NoCharacterState
      v-if="noCharacter"
      :class="['rounded-2xl', 'bg-white/80 dark:bg-black/75']"
      @manage="router.push('/settings/airi-card')"
    />
    <Section
      v-else
      :title="t('settings.pages.scene.background_image.title')"
      icon="i-solar:gallery-bold-duotone"
      :class="['rounded-2xl', 'bg-white/80 dark:bg-black/75', 'backdrop-blur-lg']"
    >
      <div :class="['flex flex-col gap-4']">
        <div :class="['flex flex-wrap gap-2']">
          <Button
            icon="i-solar:upload-bold-duotone"
            :label="t('settings.pages.scene.background_image.upload')"
            @click="fileInputRef?.click()"
          />
          <Button
            v-if="activeBackgroundId !== 'none'"
            icon="i-solar:close-circle-bold-duotone"
            :label="t('settings.pages.scene.background_image.clear')"
            @click="activeBackgroundId = 'none'"
          />
          <input ref="fileInputRef" type="file" accept="image/*" hidden @change="handleFileChange">
        </div>

        <!-- Two images side by side in a narrow window, and more of them as soon as each one keeps 16rem. -->
        <ul v-if="sceneEntries.length" :class="['m-0 grid list-none gap-3 p-0', 'grid-cols-[repeat(auto-fill,minmax(min(16rem,calc(50%-0.375rem)),1fr))]']">
          <li
            v-for="background in sceneEntries"
            :key="background.id"
            :data-settings-search="sceneBackgroundSearchKey(background.id)"
            :class="[
              'group relative aspect-square overflow-hidden rounded-xl', 'bg-neutral-100 dark:bg-neutral-800',
              background.id === activeBackgroundId ? 'ring-3 ring-primary-400' : '',
            ]"
          >
            <!-- The whole image chooses the background. -->
            <button
              type="button"
              :aria-pressed="background.id === activeBackgroundId"
              :aria-label="t('settings.pages.scene.gallery.use', { name: titleOf(background) })"
              :class="['absolute inset-0 block h-full w-full', 'outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-primary-400']"
              @click="activeBackgroundId = background.id"
            >
              <img v-if="backgroundStore.getBackgroundUrl(background.id)" :src="backgroundStore.getBackgroundUrl(background.id)!" alt="" :class="['h-full w-full object-cover']">
              <span
                v-if="background.id !== activeBackgroundId"
                :class="['absolute inset-0 bg-black/20', 'opacity-0 transition-opacity duration-150 ease-linear group-hover:opacity-100']"
                aria-hidden="true"
              />
            </button>
            <div :class="['pointer-events-none absolute inset-x-0 bottom-0', 'flex items-center gap-1.5 bg-black/60 px-2.5 py-1.5', 'text-xs text-white font-medium']">
              <span v-if="background.id === activeBackgroundId" :class="['i-solar:check-circle-bold shrink-0 text-sm']" aria-hidden="true" />
              <span :class="['min-w-0 truncate']">{{ titleOf(background) }}</span>
              <!-- The title gets clipped first, so the source that tells a market background from an upload stays. -->
              <span
                v-if="background.marketSource"
                :class="['shrink-0 whitespace-nowrap opacity-80']"
                :title="background.marketSource.terms ? marketTermKeys(background.marketSource.terms).map(key => t(key)).join(' · ') : undefined"
                data-market-source
                :data-market-item="background.marketSource.itemId"
              >
                · {{ marketUpdates.canUpdate(background.marketSource) ? t('settings.pages.card.market.has_update') : t('settings.pages.card.market.source') }}
              </span>
            </div>
            <!-- The author published a newer version. The background changes only when the user asks for it. -->
            <Button
              v-if="marketUpdates.canUpdate(background.marketSource)"
              size="sm"
              icon="i-solar:refresh-linear"
              :label="t('settings.pages.card.market.update')"
              :disabled="marketUpdates.isUpdating(background.marketSource)"
              :loading="marketUpdates.isUpdating(background.marketSource)"
              :class="['absolute left-2 top-2']"
              @click="marketUpdates.update(background.marketSource)"
            />
            <button
              v-if="background.type !== 'builtin'"
              type="button"
              :aria-label="armedId === background.id ? undefined : t('settings.pages.scene.gallery.delete')"
              :title="t('settings.pages.scene.gallery.delete')"
              :class="[
                'absolute right-2 top-2 h-7 flex items-center gap-1 rounded-full px-1.75', 'bg-white/90 text-xs dark:bg-neutral-900/90',
                'outline-none transition-opacity duration-150 ease-linear focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-primary-400',
                armedId === background.id
                  ? 'font-semibold text-red-500 dark:text-red-400'
                  : 'text-neutral-600 opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 dark:text-neutral-300',
              ]"
              @click="remove(background.id)"
              @pointerleave="event => event.pointerType === 'mouse' && disarm(background.id)"
              @blur="disarm(background.id)"
            >
              <span :class="[armedId === background.id ? 'i-solar:trash-bin-trash-bold' : 'i-solar:trash-bin-trash-linear', 'text-sm']" aria-hidden="true" />
              <span v-if="armedId === background.id">{{ t('settings.pages.scene.gallery.delete-again') }}</span>
            </button>
          </li>
        </ul>
        <p v-else :class="['m-0 rounded-xl px-4 py-6 text-center text-sm', 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400']">
          {{ t('settings.pages.scene.gallery.empty') }}
        </p>
      </div>
    </Section>

    <Callout theme="lime" :label="t('settings.pages.scene.tip.label')">
      <!-- The texts of some languages hold a tag. -->
      <div v-html="t('settings.pages.scene.tip.description')" />
    </Callout>
  </div>

  <!-- Background Icon Decoration -->
  <div
    v-motion
    :class="[
      'text-neutral-200/50 dark:text-neutral-600/20',
      'pointer-events-none fixed bottom-0 right--5 z--1',
      'size-60 flex items-center justify-center',
    ]"
    :style="{ top: 'calc(100dvh - 15rem)' }"
    :initial="{ scale: 0.9, opacity: 0, y: 20 }"
    :enter="{ scale: 1, opacity: 1, y: 0 }"
    :duration="500"
  >
    <div :class="['text-6xl', 'i-solar:armchair-2-bold-duotone']" />
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.scene.title
  subtitleKey: settings.title
  descriptionKey: settings.pages.scene.description
  icon: i-solar:armchair-2-bold-duotone
  settingsEntry: true
  order: 3
  stageTransition:
    name: slide
    pageSpecificAvailable: true
</route>
