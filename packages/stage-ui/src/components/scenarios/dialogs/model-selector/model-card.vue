<script setup lang="ts">
import type { ListedDisplayModel } from './use-listed-display-models'

import { Button, Progress } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger, EditableArea, EditableEditTrigger, EditableInput, EditablePreview, EditableRoot, EditableSubmitTrigger } from 'reka-ui'
import { useI18n } from 'vue-i18n'

import { useMarketItemUpdate } from '../../../../composables/use-market-item-update'
import { marketTermKeys } from '../../../../libs/market-items'
import { displayModelFormatNames, useDisplayModelsStore } from '../../../../stores/display-models'

const props = withDefaults(defineProps<{
  model: ListedDisplayModel
  /** Draws the selection ring around the preview. @default false */
  highlighted?: boolean
  /** The size classes of the preview. The model picker and the model library lay the card out differently. */
  previewClass?: string | string[]
}>(), {
  highlighted: false,
  previewClass: 'h-full min-w-80 w-full lg:min-h-60 md:min-w-70 sm:min-w-65',
})

const displayModelStore = useDisplayModelsStore()
const { syncStatuses, syncErrors, uploadProgress, downloadProgress } = storeToRefs(displayModelStore)
const { t } = useI18n()
const marketUpdates = useMarketItemUpdate()

const syncLabels = {
  'local-only': () => t('settings.model-select.select-model.sync.status.local-only'),
  'queued': () => t('settings.model-select.select-model.sync.status.queued'),
  'uploading': () => t('settings.model-select.select-model.sync.status.uploading'),
  'synced': () => t('settings.model-select.select-model.sync.status.synced'),
  'cloud-only': () => t('settings.model-select.select-model.sync.status.cloud-only'),
  'downloading': () => t('settings.model-select.select-model.sync.status.downloading'),
  'failed': () => t('settings.model-select.select-model.sync.status.failed'),
}

// The card store removes the references to a deleted model. A model that the account
// keeps stays referenced, because it can download again.
async function handleRemoveModel(model: { id: string }) {
  await displayModelStore.removeDisplayModel(model.id)
}
</script>

<template>
  <!--
    One display model: its options menu, its preview, its name, its format, and its synchronization state.
    The `details` slot adds lines below the format. The default slot holds the actions of the host.
  -->
  <div v-auto-animate class="relative gap-2">
    <div
      :class="[
        'absolute',
        'left-3 top-4 z-1',
      ]"
    >
      <DropdownMenuRoot>
        <DropdownMenuTrigger
          :class="[
            'h-7 w-7',
            'flex items-center justify-center',
            'rounded-lg',
            'text-white',
            'backdrop-blur-sm',
            'transition-colors duration-200 ease-in-out',
            'bg-neutral-900/20',
            'hover:bg-neutral-900/45 active:bg-neutral-900/60',
            'dark:bg-neutral-950/50',
            'hover:dark:bg-neutral-900/65 active:dark:bg-neutral-900/90',
          ]"
          :aria-label="t('settings.model-select.select-model.options', { name: model.name })"
        >
          <div class="i-solar:menu-dots-bold" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            :class="[
              'transition-colors',
              'duration-200 ease-in-out',
              'will-change-[opacity,transform] z-10000 max-w-45',
              'rounded-lg p-0.5 text-white shadow-md',
              'outline-none',
              'data-[side=bottom]:animate-slideUpAndFade data-[side=left]:animate-slideRightAndFade data-[side=right]:animate-slideLeftAndFade data-[side=top]:animate-slideDownAndFade dark:text-black',
              'bg-neutral-900/30 dark:bg-neutral-950/50',
              'backdrop-blur-sm',
            ]"
            align="start"
            side="bottom"
            :side-offset="4"
          >
            <DropdownMenuItem
              :class="[
                'transition-colors',
                'duration-200 ease-in-out',
                'relative flex cursor-pointer select-none',
                'items-center rounded-md px-3 py-2',
                'text-base leading-none outline-none',
                'data-[disabled]:pointer-events-none sm:text-sm',
                'data-[highlighted]:bg-red-900/20 dark:data-[highlighted]:bg-red-100/20',
                'text-white dark:text-white data-[highlighted]:text-red-200 dark:data-[highlighted]:text-red-200',
              ]"
            >
              <button
                v-if="!model.cloudOnly" :class="[
                  'flex items-center gap-1',
                  'outline-none',
                ]" @click="handleRemoveModel(model)"
              >
                <div class="i-solar:trash-bin-minimalistic-bold-duotone" />
                <div>{{ t('settings.model-select.select-model.remove') }}</div>
              </button>
              <button
                v-else :class="[
                  'flex items-center gap-1',
                  'outline-none',
                ]" @click="displayModelStore.deleteCloudDisplayModel(model.id)"
              >
                <div class="i-solar:cloud-cross-bold-duotone" />
                <div>{{ t('settings.model-select.select-model.sync.delete-cloud') }}</div>
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem
              v-if="model.cloudOnly && syncStatuses[model.id] === 'cloud-only'"
              :class="[
                'transition-colors',
                'duration-200 ease-in-out',
                'relative flex cursor-pointer select-none',
                'items-center rounded-md px-3 py-2',
                'text-base leading-none outline-none',
                'data-[disabled]:pointer-events-none sm:text-sm',
                'data-[highlighted]:bg-neutral-100/20',
                'text-white dark:text-white',
              ]"
            >
              <button
                :class="[
                  'flex items-center gap-1',
                  'outline-none',
                ]" @click="displayModelStore.downloadDisplayModel(model.id)"
              >
                <div class="i-solar:cloud-download-bold-duotone" />
                <div>{{ t('settings.model-select.select-model.sync.download') }}</div>
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem
              v-if="syncStatuses[model.id] === 'local-only' || syncStatuses[model.id] === 'failed'"
              :class="[
                'transition-colors',
                'duration-200 ease-in-out',
                'relative flex cursor-pointer select-none',
                'items-center rounded-md px-3 py-2',
                'text-base leading-none outline-none',
                'data-[disabled]:pointer-events-none sm:text-sm',
                'data-[highlighted]:bg-neutral-100/20',
                'text-white dark:text-white',
              ]"
            >
              <button
                :class="[
                  'flex items-center gap-1',
                  'outline-none',
                ]" @click="displayModelStore.uploadDisplayModel(model.id)"
              >
                <div class="i-solar:cloud-upload-bold-duotone" />
                <div>{{ t('settings.model-select.select-model.sync.upload') }}</div>
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem
              v-if="syncStatuses[model.id] === 'synced' && !model.cloudOnly"
              :class="[
                'transition-colors',
                'duration-200 ease-in-out',
                'relative flex cursor-pointer select-none',
                'items-center rounded-md px-3 py-2',
                'text-base leading-none outline-none',
                'data-[disabled]:pointer-events-none sm:text-sm',
                'data-[highlighted]:bg-red-900/20 dark:data-[highlighted]:bg-red-100/20',
                'text-white dark:text-white data-[highlighted]:text-red-200 dark:data-[highlighted]:text-red-200',
              ]"
            >
              <button
                :class="[
                  'flex items-center gap-1',
                  'outline-none',
                ]" @click="displayModelStore.deleteCloudDisplayModel(model.id)"
              >
                <div class="i-solar:cloud-cross-bold-duotone" />
                <div>{{ t('settings.model-select.select-model.sync.delete-cloud') }}</div>
              </button>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </div>
    <!-- Generated previews have other shapes, for example 9:16 for VRM. The zero minimum height keeps every preview at 12:16. -->
    <div
      :class="[
        'aspect-12/16',
        'px-1 py-2',
        props.previewClass, 'min-h-0',
      ]"
    >
      <img
        v-if="model.previewImage"
        :src="model.previewImage"
        draggable="false"
        :class="[
          'h-full w-full rounded-xl object-cover',
          'transition-all duration-200 ease-in-out',
          props.highlighted ? 'ring-3 ring-primary-400' : 'ring-0 ring-transparent',
        ]"
      >
      <div
        v-else-if="model.cloudOnly"
        :class="[
          'h-full w-full flex flex-col items-center justify-center gap-2 rounded-xl',
          'bg-neutral-100 dark:bg-neutral-900 text-neutral-400 dark:text-neutral-600',
          'transition-all duration-200 ease-in-out',
          syncStatuses[model.id] === 'downloading' ? 'animate-pulse motion-reduce:animate-none' : '',
          props.highlighted ? 'ring-3 ring-primary-400' : 'ring-0 ring-transparent',
        ]"
      >
        <div :class="[syncStatuses[model.id] === 'downloading' ? 'i-solar:cloud-download-bold-duotone' : 'i-solar:cloud-bold-duotone', 'text-4xl opacity-75']" />
      </div>
      <div
        v-else :class="[
          'relative',
          'h-full w-full',
          'flex flex-col items-center justify-center gap-2',
          'overflow-hidden rounded-xl',
          'bg-neutral-100',
          'transition-all duration-200 ease-in-out',
          'dark:bg-neutral-900',
          props.highlighted ? 'ring-3 ring-primary-400' : 'ring-0 ring-transparent',
        ]"
      >
        <div class="i-solar:question-square-bold-duotone text-4xl opacity-75" />
        <div
          :class="[
            'absolute top-0',
            'flex flex-col gap-0',
            'translate-x--7 translate-y-100% rotate-45 scale-250',
            'opacity-5',
          ]"
        >
          <div
            :class="[
              'translate-x-7 translate-y--2',
              'text-nowrap text-sm',
              'sm:text-sm',
            ]"
          >
            {{ t('settings.model-select.select-model.no-preview') }} {{ t('settings.model-select.select-model.no-preview') }}
          </div>
          <div
            :class="[
              'translate-x-0 translate-y--0',
              'text-nowrap text-sm',
              'sm:text-sm',
            ]"
          >
            {{ t('settings.model-select.select-model.no-preview') }} {{ t('settings.model-select.select-model.no-preview') }}
          </div>
          <div
            :class="[
              'translate-x--7 translate-y-2',
              'text-nowrap text-sm',
              'sm:text-sm',
            ]"
          >
            {{ t('settings.model-select.select-model.no-preview') }} {{ t('settings.model-select.select-model.no-preview') }}
          </div>
        </div>
      </div>
    </div>
    <div class="w-full flex flex-col">
      <div
        :class="[
          'w-full',
          'flex-1',
          'px-2 py-4',
        ]"
      >
        <EditableRoot
          v-slot="{ isEditing }"
          :default-value="model.name"
          :placeholder="t('settings.model-select.select-model.name')"
          class="flex gap-2"
          auto-resize
        >
          <EditableArea class="w-[calc(100%-8px-1rem)] dark:text-white">
            <EditablePreview
              :class="[
                'line-clamp-1 text-ellipsis',
                'w-[calc(100%-8px)]',
                'overflow-hidden',
              ]"
            />
            <EditableInput class="w-[calc(100%-8px)]! placeholder:text-neutral-700 dark:placeholder:text-neutral-600" />
          </EditableArea>
          <EditableEditTrigger v-if="!isEditing">
            <div class="i-solar:pen-2-line-duotone opacity-50" />
          </EditableEditTrigger>
          <div v-else class="flex gap-2">
            <EditableSubmitTrigger>
              <div class="i-solar:check-read-line-duotone opacity-50" />
            </EditableSubmitTrigger>
          </div>
        </EditableRoot>
        <div
          :class="[
            'flex items-center gap-1',
            'text-neutral-400',
            'dark:text-neutral-600',
          ]"
        >
          <div class="i-solar:tag-horizontal-bold" />
          <div>{{ displayModelFormatNames[model.format] }}</div>
          <!-- The label names the source, as on a character from the market. It tells a market model from a preset. -->
          <div v-if="model.market" :class="['min-w-0 truncate']" data-market-source :data-market-item="model.market.itemId">
            · {{ marketUpdates.canUpdate(model.market) ? t('settings.pages.card.market.has_update') : t('settings.pages.card.market.source') }}
          </div>
        </div>
        <!-- What the author lets the user do with a model from the market. -->
        <div v-if="model.market?.terms" :class="['text-xs text-neutral-400 dark:text-neutral-600']" data-market-terms>
          {{ marketTermKeys(model.market.terms).map(key => t(key)).join(' · ') }}
        </div>
        <slot name="details" />
        <div
          v-if="syncStatuses[model.id]" :class="[
            'flex items-center gap-1',
            'text-xs text-neutral-400',
            'dark:text-neutral-600',
          ]"
        >
          <div class="i-solar:cloud-bold" />
          <div v-if="syncStatuses[model.id] === 'uploading' && uploadProgress[model.id] !== undefined">
            {{ t('settings.model-select.select-model.sync.upload-progress', { percent: uploadProgress[model.id] }) }}
          </div>
          <div v-else-if="syncStatuses[model.id] === 'downloading' && downloadProgress[model.id] !== undefined">
            {{ t('settings.model-select.select-model.sync.download-progress', { percent: downloadProgress[model.id] }) }}
          </div>
          <div v-else>
            {{ syncLabels[syncStatuses[model.id]]() }}
          </div>
        </div>
        <Progress
          v-if="syncStatuses[model.id] === 'uploading' && uploadProgress[model.id] !== undefined"
          :progress="uploadProgress[model.id]"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="uploadProgress[model.id]"
          :aria-label="t('settings.model-select.select-model.sync.status.uploading')"
          class="mt-1"
        />
        <Progress
          v-if="syncStatuses[model.id] === 'downloading' && downloadProgress[model.id] !== undefined"
          :progress="downloadProgress[model.id]"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="downloadProgress[model.id]"
          :aria-label="t('settings.model-select.select-model.sync.status.downloading')"
          class="mt-1"
        />
        <div v-if="syncErrors[model.id]" class="line-clamp-2 text-xs text-red-500">
          {{ syncErrors[model.id] }}
        </div>
        <!-- The author published a newer version. The model changes only when the user asks for it. -->
        <Button
          v-if="marketUpdates.canUpdate(model.market)"
          size="sm"
          icon="i-solar:refresh-linear"
          :label="t('settings.pages.card.market.update')"
          :disabled="marketUpdates.isUpdating(model.market)"
          :loading="marketUpdates.isUpdating(model.market)"
          class="mt-2"
          @click="marketUpdates.update(model.market)"
        />
      </div>
      <slot />
    </div>
  </div>
</template>
