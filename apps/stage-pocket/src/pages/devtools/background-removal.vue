<script setup lang="ts">
import { createBackgroundRemovalAdapter } from '@proj-airi/stage-ui/libs/inference/adapters/background-removal'
import { Alert, Button, Checkbox, GhostButton, InputFile } from '@proj-airi/ui'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

const adapter = createBackgroundRemovalAdapter()

const error = ref<unknown>()
const loading = ref(true)
const processing = ref(false)
const progressPercent = ref(0)
const currentProcessingIndex = ref(-1)
const autoProcess = ref(false)
const previewImage = ref<string | null>(null)
const previewPosition = ref({ x: 0, y: 0 })

interface ImageItem {
  file: File
  originalUrl: string
  processedUrl: string | null
  status: 'pending' | 'processing' | 'done' | 'error'
}

const imageItems = ref<ImageItem[]>([])
const imageFiles = ref<File[]>([])

const pendingCount = computed(() => imageItems.value.filter(item => item.status === 'pending').length)
const doneCount = computed(() => imageItems.value.filter(item => item.status === 'done').length)

// Watch for new files and add to imageItems
watch(imageFiles, (newFiles) => {
  if (newFiles.length === 0)
    return

  const existingNames = new Set(imageItems.value.map(item => item.file.name))
  const newItems: ImageItem[] = newFiles
    .filter(file => !existingNames.has(file.name))
    .map(file => ({
      file,
      originalUrl: URL.createObjectURL(file),
      processedUrl: null,
      status: 'pending' as const,
    }))

  imageItems.value.push(...newItems)

  // Auto process if enabled
  if (autoProcess.value && newItems.length > 0 && !processing.value) {
    processAllImages()
  }
})

// Watch for autoProcess toggle - process pending images when enabled
watch(autoProcess, (enabled) => {
  if (enabled && !processing.value && pendingCount.value > 0) {
    processAllImages()
  }
})

onMounted(async () => {
  try {
    // Worker auto-detects WebGPU and falls back to WASM if unavailable
    await adapter.load()
  }
  catch (err) {
    error.value = err
  }

  loading.value = false
})

onUnmounted(() => {
  adapter.terminate()
})

async function processImage(item: ImageItem, index: number): Promise<void> {
  if (adapter.state !== 'ready')
    return

  try {
    item.status = 'processing'
    currentProcessingIndex.value = index

    // Load image into a canvas to get ImageData
    const img = new Image()
    img.src = item.originalUrl
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('Failed to load image'))
    })

    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')
    if (!ctx)
      return

    ctx.drawImage(img, 0, 0)
    const imageData = ctx.getImageData(0, 0, img.width, img.height)

    // Process in worker (off main thread!)
    const resultData = await adapter.processImage(imageData)

    // Draw result to canvas for export
    ctx.putImageData(resultData, 0, 0)
    item.processedUrl = canvas.toDataURL('image/png')
    item.status = 'done'
  }
  catch {
    item.status = 'error'
  }
}

async function processAllImages() {
  if (adapter.state !== 'ready' || processing.value)
    return

  processing.value = true
  progressPercent.value = 0

  const pendingItems = imageItems.value.filter(item => item.status === 'pending')
  const totalImages = pendingItems.length

  for (let i = 0; i < totalImages; ++i) {
    await processImage(pendingItems[i], imageItems.value.indexOf(pendingItems[i]))
    progressPercent.value = Math.round(((i + 1) / totalImages) * 100)
  }

  processing.value = false
  currentProcessingIndex.value = -1
}

function downloadImage(index: number) {
  const item = imageItems.value[index]
  if (!item || !item.processedUrl)
    return

  // Get original filename and create new filename with suffix
  const originalFileName = item.file.name
  const fileNameWithoutExt = originalFileName.substring(0, originalFileName.lastIndexOf('.')) || originalFileName
  const newFileName = `${fileNameWithoutExt}-background-removed.png`

  const link = document.createElement('a')
  link.href = item.processedUrl
  link.download = newFileName
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function downloadAllImages() {
  const doneItems = imageItems.value.filter(item => item.status === 'done')
  if (doneItems.length === 0)
    return

  doneItems.forEach((_, i) => {
    const index = imageItems.value.indexOf(doneItems[i])
    setTimeout(downloadImage, i * 100, index)
  })
}

function removeImage(index: number) {
  const item = imageItems.value[index]
  if (item.originalUrl)
    URL.revokeObjectURL(item.originalUrl)
  imageItems.value.splice(index, 1)
}

function clearAllImages() {
  imageItems.value.forEach((item) => {
    if (item.originalUrl)
      URL.revokeObjectURL(item.originalUrl)
  })
  imageItems.value = []
}

function showPreview(url: string, event: MouseEvent) {
  previewImage.value = url
  updatePreviewPosition(event)
}

function updatePreviewPosition(event: MouseEvent) {
  previewPosition.value = {
    x: event.clientX + 16,
    y: event.clientY + 16,
  }
}

function hidePreview() {
  previewImage.value = null
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- Loading state -->
    <div
      v-if="loading"
      :class="[
        'flex items-center justify-center gap-2',
        'py-8',
        'text-neutral-500',
      ]"
    >
      <div class="i-svg-spinners:ring-resize text-2xl" />
      <span>Loading model...</span>
    </div>

    <!-- Error state -->
    <Alert v-else-if="error" tone="danger">
      {{ error }}
    </Alert>

    <!-- Main content -->
    <template v-else>
      <!-- File upload area -->
      <InputFile v-model="imageFiles" accept="image/*" multiple class="w-full" />

      <!-- Controls -->
      <div
        :class="[
          'flex flex-wrap items-center justify-between gap-4',
        ]"
      >
        <div class="flex items-center gap-3">
          <label
            :class="[
              'flex items-center gap-2',
              'cursor-pointer',
            ]"
          >
            <Checkbox v-model="autoProcess" />
            <span class="text-sm">Auto process on upload</span>
          </label>
        </div>
        <div class="flex gap-2">
          <Button
            v-if="pendingCount > 0"
            :label="processing ? `Processing... ${progressPercent}%` : `Process ${pendingCount} image${pendingCount > 1 ? 's' : ''}`"
            :disabled="processing"
            :loading="processing"
            @click="processAllImages"
          />
          <Button
            v-if="doneCount > 0"

            :label="`Download All (${doneCount})`"
            icon="i-solar:download-minimalistic-bold"
            @click="downloadAllImages"
          />
          <GhostButton
            v-if="imageItems.length > 0"

            label="Clear All"
            icon="i-solar:trash-bin-trash-line-duotone"
            @click="clearAllImages"
          />
        </div>
      </div>

      <!-- Image Table -->
      <div
        :class="[
          'overflow-x-auto',
          'border-1 border-neutral-200 rounded-lg border-solid',
          'dark:border-neutral-700',
        ]"
      >
        <table class="w-full text-left text-sm">
          <thead class="bg-neutral-100 dark:bg-neutral-800">
            <tr>
              <th class="px-4 py-3 font-medium">
                Original
              </th>
              <th class="px-4 py-3 font-medium">
                Processed
              </th>
              <th class="px-4 py-3 font-medium">
                Filename
              </th>
              <th class="px-4 py-3 font-medium">
                Status
              </th>
              <th class="px-4 py-3 font-medium">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="imageItems.length === 0">
              <td
                colspan="5"
                :class="[
                  'px-4 py-8',
                  'text-center text-neutral-400',
                ]"
              >
                No images uploaded yet
              </td>
            </tr>
            <tr
              v-for="(item, index) in imageItems"
              :key="item.file.name"
              :class="[
                'border-1 border-t border-neutral-200 border-solid',
                'dark:border-neutral-700',
                item.status === 'processing' ? 'bg-emerald-50 dark:bg-emerald-900/20' : '',
              ]"
            >
              <!-- Original thumbnail -->
              <td class="px-4 py-3">
                <div
                  :class="[
                    'h-16 w-16',
                    'cursor-pointer',
                    'overflow-hidden',
                    'border-1 border-neutral-200 rounded-lg border-solid',
                    'dark:border-neutral-700',
                  ]"
                  @mouseenter="showPreview(item.originalUrl, $event)"
                  @mousemove="updatePreviewPosition"
                  @mouseleave="hidePreview"
                >
                  <img :src="item.originalUrl" class="h-full w-full object-cover">
                </div>
              </td>

              <!-- Processed thumbnail -->
              <td class="px-4 py-3">
                <div
                  :class="[
                    'h-16 w-16',
                    'overflow-hidden',
                    'border-1 border-neutral-200 rounded-lg border-solid',
                    'dark:border-neutral-700',
                    `bg-[url('data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2216%22%20height%3D%2216%22%3E%3Crect%20width%3D%228%22%20height%3D%228%22%20fill%3D%22%23ccc%22%2F%3E%3Crect%20x%3D%228%22%20y%3D%228%22%20width%3D%228%22%20height%3D%228%22%20fill%3D%22%23ccc%22%2F%3E%3C%2Fsvg%3E')]`,
                    item.processedUrl ? 'cursor-pointer' : '',
                  ]"
                  @mouseenter="item.processedUrl && showPreview(item.processedUrl, $event)"
                  @mousemove="updatePreviewPosition"
                  @mouseleave="hidePreview"
                >
                  <img v-if="item.processedUrl" :src="item.processedUrl" class="h-full w-full object-cover">
                  <div
                    v-else-if="item.status === 'processing'"
                    :class="[
                      'h-full w-full',
                      'flex items-center justify-center',
                      'bg-neutral-100',
                      'dark:bg-neutral-800',
                    ]"
                  >
                    <div class="i-svg-spinners:ring-resize text-emerald-500" />
                  </div>
                  <div
                    v-else
                    :class="[
                      'h-full w-full',
                      'flex items-center justify-center',
                      'bg-neutral-100',
                      'text-neutral-400',
                      'dark:bg-neutral-800',
                    ]"
                  >
                    -
                  </div>
                </div>
              </td>

              <!-- Filename -->
              <td
                :class="[
                  'max-w-48',
                  'truncate',
                  'px-4 py-3',
                ]"
                :title="item.file.name"
              >
                {{ item.file.name }}
              </td>

              <!-- Status -->
              <td class="px-4 py-3">
                <span
                  :class="[
                    'inline-flex items-center gap-1',
                    'rounded-full',
                    'px-2 py-1',
                    'text-xs font-medium',
                    {
                      'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400': item.status === 'pending',
                      'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-400': item.status === 'processing',
                      'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-400': item.status === 'done',
                      'bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-400': item.status === 'error',
                    },
                  ]"
                >
                  <div v-if="item.status === 'processing'" class="i-svg-spinners:ring-resize text-xs" />
                  <div v-else-if="item.status === 'done'" class="i-solar:check-circle-bold text-xs" />
                  <div v-else-if="item.status === 'error'" class="i-solar:close-circle-bold text-xs" />
                  <div v-else class="i-solar:clock-circle-linear text-xs" />
                  {{ item.status === 'pending' ? 'Pending' : item.status === 'processing' ? 'Processing' : item.status === 'done' ? 'Done' : 'Error' }}
                </span>
              </td>

              <!-- Actions -->
              <td class="px-4 py-3">
                <div class="flex gap-2">
                  <Button
                    v-if="item.status === 'done'"
                    size="sm"
                    icon="i-solar:download-minimalistic-bold"
                    @click="downloadImage(index)"
                  />
                  <Button

                    size="sm"
                    icon="i-solar:trash-bin-trash-bold"
                    :disabled="item.status === 'processing'"
                    color="red"
                    variant="primary" @click="removeImage(index)"
                  />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <!-- Preview tooltip -->
    <Teleport to="body">
      <div
        v-if="previewImage"
        :class="[
          'pointer-events-none',
          'fixed z-50',
          'overflow-hidden',
          'border-1 border-neutral-200 rounded-xl border-solid',
          'shadow-2xl',
          `bg-[url('data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2216%22%20height%3D%2216%22%3E%3Crect%20width%3D%228%22%20height%3D%228%22%20fill%3D%22%23ccc%22%2F%3E%3Crect%20x%3D%228%22%20y%3D%228%22%20width%3D%228%22%20height%3D%228%22%20fill%3D%22%23ccc%22%2F%3E%3C%2Fsvg%3E')]`,
          'dark:border-neutral-700',
        ]"
        :style="{
          left: `${previewPosition.x}px`,
          top: `${previewPosition.y}px`,
          maxWidth: '400px',
          maxHeight: '400px',
        }"
      >
        <img :src="previewImage" class="max-h-96 max-w-96 object-contain">
      </div>
    </Teleport>
  </div>
</template>
