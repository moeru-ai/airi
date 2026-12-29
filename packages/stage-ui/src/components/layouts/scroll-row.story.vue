<script setup lang="ts">
import { shallowRef } from 'vue'

import RadioCardSimple from '../menu/radio-card-simple.vue'
import ScrollRow from './scroll-row.vue'

const providers = ['OpenAI', 'Anthropic', 'DeepSeek', 'Ollama', 'OpenRouter']
const fits = shallowRef('OpenAI')
const cutOff = shallowRef('Ollama')
</script>

<template>
  <Story title="Scroll Row" group="misc" :layout="{ type: 'grid', width: 420, height: 120 }">
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="cut-off" title="Narrow, with the fourth card selected">
      <ScrollRow as="fieldset" role="radiogroup">
        <RadioCardSimple v-for="name in providers" :id="`cut-off-${name}`" :key="name" v-model="cutOff" name="cut-off" :value="name" :title="name" description="A provider of chat models" />
      </ScrollRow>
    </Variant>

    <Variant id="fits" title="Every card fits">
      <ScrollRow as="fieldset" role="radiogroup">
        <RadioCardSimple :id="`fits-${providers[0]}`" v-model="fits" name="fits" :value="providers[0]!" :title="providers[0]!" />
      </ScrollRow>
    </Variant>
  </Story>
</template>
