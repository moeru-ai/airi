<script setup lang="ts">
import { filterBrightness, formatRgb, rgb } from 'culori'
import { computed } from 'vue'

const props = withDefaults(defineProps<{
  title: string
  subtitle: string
  backgroundLabel?: string
  description: string
  image?: string
  cardHeight?: number
  cardWidth?: number
  primaryColor: string
  primaryColorDark?: string
  secondaryColor: string
  backgroundColor?: string
  dividerColor?: string
  dividerOpacity?: number
  textColor: string
  textShadowColor?: string
  textShadowSize?: string
  descriptionTextColor?: string
  subtitleTextColor?: string
  barWidth?: number
  barcodeCount?: number
}>(), {
  backgroundLabel: 'Character',
  cardHeight: 130,
  cardWidth: 80,
  dividerOpacity: 0.3,
  textShadowColor: '#71717a',
  textShadowSize: '0px 0px 3px',
  descriptionTextColor: '#a1a1aa',
  subtitleTextColor: '#ffffff',
  barcodeCount: 8,
  barWidth: 10,
})

// Generate random barcode lines
const barcodeLines = computed(() => {
  const lines = []
  for (let i = 0; i < props.barcodeCount; i++) {
    lines.push({
      width: Math.random() > 0.7 ? 3 : 1,
      space: Math.ceil(Math.random() * 2),
    })
  }
  return lines
})

const dimmer50 = filterBrightness(0.5)

// CSS variables for the component
const cssVars = computed(() => {
  const backgroundLabelColor = dimmer50(rgb(props.primaryColor)!)
  backgroundLabelColor.alpha = 0.1

  const backgroundMaskBackgroundColor = rgb(props.backgroundColor)!
  backgroundMaskBackgroundColor.alpha = 1

  const backgroundDotGridColor = dimmer50(rgb(props.primaryColor)!)
  backgroundDotGridColor.alpha = 0.1

  const backgroundColor = rgb(props.backgroundColor)!
  backgroundColor.alpha = 1

  const dividerColor = dimmer50(rgb(props.primaryColor)!)
  dividerColor.alpha = props.dividerOpacity

  return {
    '--card-height': `${props.cardHeight * 4}px`,
    '--card-width': `${props.cardWidth * 4}px`,
    '--bar-width': `${props.barWidth * 4}px`,

    // RGB values for colors
    '--primary-rgb': `${formatRgb(props.primaryColor)}`,
    '--secondary-rgb': `${formatRgb(props.secondaryColor)}`,
    '--text-rgb': `${formatRgb(props.textColor)}`,
    '--text-shadow-color': props.textShadowColor,
    '--text-shadow-size': props.textShadowSize,
    '--description-text-color': props.descriptionTextColor,
    '--subtitle-text-color': props.subtitleTextColor,

    // Opacity values
    '--divider-color': `${formatRgb(dividerColor)}`,
    '--divider-opacity': `${dividerColor.alpha}`,

    // Components
    '--background-color': `${formatRgb(backgroundColor)}`,
    '--background-dot-grid-color': `${formatRgb(backgroundDotGridColor)}`,
    '--background-mask-color': `${formatRgb(backgroundMaskBackgroundColor)}`,
    '--background-label-color': `${formatRgb(backgroundLabelColor)}`,
  }
})
</script>

<template>
  <div
    :class="[
      'character-card [&_.card-cover_img]:hover:translate-y-2 [&_.card-cover_img]:hover:scale-102',
      'w-fit',
      'cursor-pointer',
      'rounded-xl',
      'shadow-sm',
    ]"
    :style="cssVars"
  >
    <div
      :class="[
        'w-fit',
        'flex items-center justify-center',
        'bg-inherit',
      ]"
    >
      <div class="card-container">
        <div class="h-full flex">
          <div
            :class="[
              'main-container',
              'h-full',
              'flex flex-1 flex-col',
              'rounded-l-xl',
            ]"
          >
            <div
              :class="[
                'relative',
                'flex flex-1 flex-col',
              ]"
            >
              <!-- Background section -->
              <div
                :class="[
                  'background-section-container',
                  'relative z-1',
                  'flex flex-1 flex-col',
                  'overflow-hidden',
                  'rounded-l-xl',
                ]"
              >
                <span
                  :class="[
                    'background-label',
                    'font-quicksand font-semibold leading-[1]',
                    'absolute',
                    'mt-2',
                    'inline-block',
                  ]"
                  :style="{ writingMode: 'vertical-rl' }"
                >
                  {{ backgroundLabel }}
                </span>
              </div>
              <!-- Title section -->
              <div
                :class="[
                  'font-jura',
                  'relative z-3',
                  'pb-4 pl-4 pt-2',
                ]"
              >
                <div class="subtitle-text relative z-4">
                  <!-- Subtitle section -->
                  <!-- <div text-base font-semibold>
                    <span text-base>{{ subtitle }}</span>
                  </div> -->
                  <!-- Title section -->
                  <div
                    :class="[
                      'title-text',
                      'font-jura text-xl font-bold leading-[0.75] font-italic text-stroke-1',
                      'pt-2',
                    ]"
                    :style="{ paintOrder: 'stroke fill' }"
                  >
                    <span>{{ title }}</span>
                  </div>
                </div>
                <div
                  :class="[
                    'title-gradient',
                    'absolute bottom-0 left-0 right-0',
                    'h-full',
                  ]"
                />
              </div>
              <!-- Cover section -->
              <div
                :class="[
                  'card-cover',
                  'absolute bottom-0 left-0 right-0 top--20 z-2',
                  'overflow-hidden',
                ]"
              >
                <slot name="cover">
                  <img
                    v-if="image" :src="image"
                    :class="[
                      'h-300',
                      'object-cover',
                      'mix-blend-screen',
                      'transition-all duration-500 ease-in-out',
                    ]"
                  >
                  <div
                    v-else
                    :class="[
                      'h-300 w-full',
                      'object-cover',
                      'mix-blend-screen',
                      'transition-all duration-500 ease-in-out',
                    ]"
                  />
                </slot>
              </div>
            </div>
            <!-- Divider section -->
            <div
              :class="[
                'divider',
                'mx-5',
                'h-0.5',
                'rounded-full',
              ]"
            />
            <!-- Info section -->
            <div
              :class="[
                'description',
                'font-quicksand',
                'mx-5 mb-4 mt-2',
                'h-full max-h-[4.5rem]',
              ]"
            >
              <div class="h-full text-sm">
                {{ description }}
              </div>
            </div>
          </div>
          <!-- Holding section -->
          <div
            :class="[
              'bar-container',
              'relative z-2',
              'h-full',
              'rounded-r-xl',
            ]"
          >
            <div class="barcode-container">
              <div class="barcode">
                <div
                  v-for="(line, index) in barcodeLines" :key="index"
                  class="barcode-line"
                  :style="{
                    width: `${line.width}px`,
                    marginRight: `${line.space}px`,
                  }"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.card-container {
  height: var(--card-height);
  width: var(--card-width);
}

.main-container {
  background-color: var(--background-color);
}

.background-section-container {
  background-image: linear-gradient(to bottom, var(--primary-rgb) 0%, var(--primary-rgb) 50%);
}

.background-label {
  font-size: 4rem;
  color: var(--background-label-color);
}

.title-gradient {
  background-image: linear-gradient(to bottom, transparent 0%, var(--background-mask-color) 100%);
}

.subtitle-text {
  color: var(--subtitle-text-color);
  text-shadow: var(--text-shadow-size) var(--text-shadow-color);
}

.title-text {
  color: var(--text-rgb);
  text-shadow: var(--text-shadow-size) var(--text-rgb);
  -webkit-text-stroke: 1px var(--text-rgb);
}

.description {
  color: var(--description-text-color);
}

.divider {
  background-color: var(--divider-color);
}

.bar-container {
  width: var(--bar-width);
  background-image: linear-gradient(to bottom, var(--secondary-rgb) 0%, var(--primary-rgb) 100%);
}

.background-section-container::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 10;
  width: 100%;
  height: 100%;
  background-image: radial-gradient(circle at 2px 2px, var(--background-dot-grid-color) 2px, transparent 0);
  background-size: 10px 10px;
  transition: all 0.4s ease-in-out;
  mask-image: linear-gradient(164deg, white 0%, transparent 24%);
}

.card-cover {
  mask-image: linear-gradient(11deg, rgba(0, 0, 0, 0) 5%, rgba(0, 0, 0, 1) 13%),
    radial-gradient(#fff 57%, #ffffff00 86%);
}

.barcode {
  display: flex;
  transform: translateY(30px) rotate(90deg);
  transform-origin: center;
}

.barcode-line {
  height: 20px;
  background-color: white;
}

/* Barcode guide number sections */
.barcode::before,
.barcode::after {
  content: '';
  height: 101%;
  width: 2px;
  background-color: white;
  position: absolute;
}

.barcode::before {
  left: -10px;
}

.barcode::after {
  right: -10px;
}
</style>
