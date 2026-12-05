<script setup lang="ts">
import type { Player, Rect } from '@catchlight/player'
import type { PresenceBubblePalette, PresenceBubbleState } from '@proj-airi/stage-shared'

import { createPresenceFrameClock, PresenceBubbleAdvancer, PresenceBubblePainter } from '@proj-airi/stage-shared'
import { usePreferredReducedMotion } from '@vueuse/core'
import { formatHex } from 'culori'
import { onMounted, onUnmounted, useTemplateRef, watch } from 'vue'

const props = defineProps<{
  player: Player
  state: PresenceBubbleState
}>()

const canvasRef = useTemplateRef<HTMLCanvasElement>('canvas')
// A canvas takes color values, not classes. Each probe carries the theme class of one color,
// as in the Live2D bubble.
const panelProbe = useTemplateRef<HTMLDivElement>('panelProbe')
const shadowProbe = useTemplateRef<HTMLDivElement>('shadowProbe')
const inkProbe = useTemplateRef<HTMLDivElement>('inkProbe')
const badgeProbe = useTemplateRef<HTMLDivElement>('badgeProbe')
const badgeInkProbe = useTemplateRef<HTMLDivElement>('badgeInkProbe')

const preferredMotion = usePreferredReducedMotion()
const frameClock = createPresenceFrameClock(() => performance.now())

let advancer: PresenceBubbleAdvancer | undefined
let frameRequest: number | undefined
let lastHead: Rect | undefined

const fallbackPalette: PresenceBubblePalette = {
  panel: '#fafafa',
  shadow: '#171717',
  ink: '#404040',
  badge: '#404040',
  badgeInk: '#fafafa',
}

function readProbe(element: HTMLDivElement | null, fallback: string) {
  if (!element)
    return fallback

  return formatHex(getComputedStyle(element).backgroundColor) ?? fallback
}

function readPalette(): PresenceBubblePalette {
  return {
    panel: readProbe(panelProbe.value, fallbackPalette.panel),
    shadow: readProbe(shadowProbe.value, fallbackPalette.shadow),
    ink: readProbe(inkProbe.value, fallbackPalette.ink),
    badge: readProbe(badgeProbe.value, fallbackPalette.badge),
    badgeInk: readProbe(badgeInkProbe.value, fallbackPalette.badgeInk),
  }
}

function readHead() {
  // The player gives no box during the draw of a frame. The last box is one frame old at most.
  lastHead = props.player.zoneRect('head') ?? lastHead
  return lastHead
}

function drawFrame() {
  frameRequest = requestAnimationFrame(drawFrame)

  const canvas = canvasRef.value
  const stage = canvas?.parentElement
  if (!canvas || !stage || !advancer)
    return

  const advanced = advancer.advance({
    state: props.state,
    deltaMs: frameClock.since(),
    animated: preferredMotion.value !== 'reduce',
    resolution: window.devicePixelRatio || 1,
    stageWidth: stage.clientWidth,
    stageHeight: stage.clientHeight,
    head: readHead,
    readPalette,
  })
  if (!advanced) {
    canvas.style.visibility = 'hidden'
    return
  }

  canvas.style.width = `${advanced.frame.width}px`
  canvas.style.height = `${advanced.frame.height}px`
  canvas.style.transform = `translate(${advanced.x - advanced.frame.anchorX}px, ${advanced.y - advanced.frame.anchorY}px)`
  canvas.style.visibility = 'visible'
}

onMounted(() => {
  const canvas = canvasRef.value
  if (!canvas)
    return

  advancer = new PresenceBubbleAdvancer(new PresenceBubblePainter(() => canvas))
  advancer.refreshPalette(readPalette)
  frameRequest = requestAnimationFrame(drawFrame)
})

onUnmounted(() => {
  if (frameRequest !== undefined)
    cancelAnimationFrame(frameRequest)
  advancer = undefined
})

// The bubble must not glide from the head of the old model to the head of the new model.
watch(() => props.player, () => {
  lastHead = undefined
  advancer?.release()
})
</script>

<template>
  <div hidden>
    <div ref="panelProbe" :class="['bg-neutral-50 dark:bg-neutral-800']" />
    <div ref="shadowProbe" :class="['bg-neutral-900 dark:bg-neutral-950']" />
    <div ref="inkProbe" :class="['bg-neutral-700 dark:bg-neutral-200']" />
    <div ref="badgeProbe" :class="['bg-primary-500 dark:bg-primary-400']" />
    <div ref="badgeInkProbe" :class="['bg-neutral-50 dark:bg-neutral-900']" />
  </div>
  <canvas
    ref="canvas"
    :class="['pointer-events-none absolute left-0 top-0']"
    :style="{ visibility: 'hidden' }"
  />
</template>
