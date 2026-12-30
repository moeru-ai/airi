import type { ScreenFocus } from './screen-awareness'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { useVisionInference } from '@proj-airi/stage-ui/composables'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { holdScreenWindow, reportActivity, SCREEN_READING_LIFETIME_MS, useScreenContextStore, useVisionActivityStore, useVisionProcessingStore, useVisionStore } from '@proj-airi/stage-ui/stores/modules/vision'
import { useEventListener } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useStageWindowLifecycleStore } from '../stores/stage-window-lifecycle'
import { screenInterval, screenPrompt, screenSource } from './screen-awareness'
import { useVisionScreenCapture } from './use-vision-screen-capture'

interface Share {
  id: string
  userId: string
  sessionId: string
  continuous: boolean
  controller: AbortController
}

/**
 * The owning desktop window keeps the stream alive across settings and chat.
 * An explicit stop, a lost source, or a change of owner cancels the entire read.
 * One-shot reads release the video track before the first network request.
 */
export function useScreenAwareness() {
  const { locale, t } = useI18n()
  const auth = useAuthStore()
  const chat = useChatSessionStore()
  const lifecycle = useStageWindowLifecycleStore()
  void lifecycle.initializeWindowLifecycleBridge()
  const vision = useVisionStore()
  const processing = useVisionProcessingStore()
  const activity = useVisionActivityStore()
  const screen = useScreenContextStore()
  const { runVisionInference, lastText } = useVisionInference()
  const capture = useVisionScreenCapture({
    types: ['window', 'screen'],
    fetchWindowIcons: false,
    thumbnailSize: { width: 0, height: 0 },
  }, true)

  const share = shallowRef<Share | null>(null)
  const focus = ref<ScreenFocus>('general')
  const reading = ref(false)
  const failed = ref<'permission' | 'source' | 'inference' | null>(null)
  const description = ref('')
  const sourceId = capture.activeSourceId
  const sources = computed(() => capture.sources.value
    .filter(source => /^(?:window|screen):.+/.test(source.id))
    .map(source => ({
      value: source.id,
      label: source.name,
      icon: source.id.startsWith('screen:') ? 'i-solar:monitor-line-duotone' : 'i-solar:window-frame-line-duotone',
    })))
  const intervalMs = computed({
    get: () => screenInterval(processing.captureIntervalMs),
    set: (value: number) => { processing.captureIntervalMs = screenInterval(value) },
  })
  const visible = computed(() => lifecycle.windowLifecycle.visible && !lifecycle.windowLifecycle.minimized)
  const destination = computed(() => screen.destination && screen.destination.userId === auth.verifiedSession?.userId
    ? screen.destination.sessionId
    : chat.activeSessionId)
  const enabled = computed(() => isCustomProvidersDisabled() && vision.enabled && !!auth.verifiedSession && !!destination.value && visible.value)
  const canStart = computed(() => enabled.value && !share.value && !capture.isRefetching.value && !!screenSource(capture.sources.value, sourceId.value))
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  let timer: ReturnType<typeof setTimeout> | undefined

  async function refresh() {
    if (capture.isRefetching.value || share.value || !enabled.value)
      return
    failed.value = null
    try {
      if (window.platform === 'darwin' && await capture.checkMacOSPermission() !== 'granted') {
        failed.value = 'permission'
        return
      }
      await capture.refetchSources()
    }
    catch {
      failed.value = 'source'
    }
  }

  function releaseVideo() {
    capture.stopStream()
    video.pause()
    video.srcObject = null
  }

  function stop(reason?: typeof failed.value) {
    const previous = share.value
    share.value = null
    previous?.controller.abort()
    clearTimeout(timer)
    releaseVideo()
    reading.value = false
    description.value = ''
    lastText.value = ''
    failed.value = reason ?? null
    if (previous)
      reportActivity(screen.stop(previous.id))
  }

  async function readFrame(owner: Share) {
    const { signal } = owner.controller
    if (signal.aborted)
      return
    if (document.hidden || !enabled.value) {
      stop()
      return
    }
    reading.value = true
    let frame: string | null = null
    try {
      frame = capture.captureFrame(video)
      if (!frame) {
        stop('source')
        return
      }
      const capturedAt = Date.now()
      if (!owner.continuous)
        releaseVideo()
      reportActivity(activity.recordCapture(capturedAt))
      const text = await runVisionInference({
        workloadId: 'screen:interpret',
        imageDataUrl: frame,
        promptOverride: screenPrompt(focus.value, locale.value),
        abortSignal: signal,
      })
      signal.throwIfAborted()
      const accepted = await screen.publish(owner.id, text, capturedAt)
      signal.throwIfAborted()
      if (!accepted) {
        stop('inference')
        return
      }

      description.value = text
      reading.value = false
      reportActivity(activity.recordContextUpdates(1, Date.now()))
      if (owner.continuous) {
        // Wait for the previous response before scheduling another paid read.
        timer = setTimeout(() => void readFrame(owner), intervalMs.value)
      }
      else {
        timer = setTimeout(stop, Math.max(0, capturedAt + SCREEN_READING_LIFETIME_MS - Date.now()))
      }
    }
    catch {
      if (!signal.aborted)
        stop(frame ? 'inference' : 'source')
    }
  }

  async function start(continuous: boolean) {
    if (!canStart.value || !auth.verifiedSession || document.hidden)
      return

    const owner: Share = {
      id: nanoid(),
      sessionId: destination.value,
      userId: auth.verifiedSession.userId,
      controller: new AbortController(),
      continuous,
    }
    const { signal } = owner.controller
    share.value = owner
    failed.value = null
    reading.value = true
    timer = setTimeout(stop, 15_000, 'source')
    try {
      await holdScreenWindow(owner.id, signal)
      signal.throwIfAborted()
      const started = await screen.begin({ id: owner.id, sessionId: owner.sessionId, userId: owner.userId })
      if (signal.aborted) {
        await screen.stop(owner.id)
        return
      }
      if (!started) {
        stop()
        return
      }
      const stream = await capture.startStream(signal)
      signal.throwIfAborted()
      for (const track of stream.getVideoTracks())
        track.addEventListener('ended', () => stop('source'), { once: true, signal })
      video.srcObject = stream
      await video.play()
      signal.throwIfAborted()
      clearTimeout(timer)
      await readFrame(owner)
    }
    catch {
      if (!signal.aborted)
        stop('source')
    }
  }

  // Chromium can keep a capturing page visible after Electron hides its window.
  watch([enabled, destination, () => auth.verifiedSession?.userId], () => {
    const owner = share.value
    if (owner && (!enabled.value || owner.sessionId !== destination.value || owner.userId !== auth.verifiedSession?.userId))
      stop()
  }, { flush: 'sync' })
  watch(() => screen.current?.id, (id, previousId) => {
    if (share.value && previousId === share.value.id && id !== previousId)
      stop()
  })
  useEventListener(document, 'visibilitychange', () => {
    if (document.hidden && share.value)
      stop()
  })
  useEventListener(window, 'pagehide', () => stop())
  onScopeDispose(() => {
    stop()
    capture.cleanup()
  })

  const error = computed(() => {
    if (failed.value === 'permission')
      return t('settings.pages.modules.vision.screen.permission')
    if (failed.value === 'source')
      return t('settings.pages.modules.vision.screen.source-error')
    if (failed.value === 'inference')
      return t('settings.pages.modules.vision.screen.read-error')
    return ''
  })

  return {
    sources,
    sourceId,
    focus,
    intervalMs,
    enabled,
    canStart,
    error,
    needsPermission: computed(() => failed.value === 'permission'),
    hasFetched: capture.hasFetchedOnce,
    refreshing: capture.isRefetching,
    active: computed(() => !!share.value),
    continuous: computed(() => !!share.value?.continuous),
    reading,
    description,
    requestPermission: capture.requestMacOSPermission,
    refresh,
    start,
    stop,
  }
}
