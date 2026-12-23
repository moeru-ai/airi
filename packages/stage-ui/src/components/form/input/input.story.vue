<script setup lang="ts">
import { Input } from '@proj-airi/ui'
import { ref } from 'vue'

const textValue = ref('')
const filledTextValue = ref('Sample text')
const passwordValue = ref('secret-password')
const emailValue = ref('user@example.com')
const numberValue = ref('42')
const urlValue = ref('https://example.com')
</script>

<template>
  <Story
    title="Input"
    group="form"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="text-empty"
      title="Text Input (Empty)"
    >
      <Input
        v-model="textValue"
        placeholder="Enter text..."
      />
    </Variant>

    <Variant
      id="text-filled"
      title="Text Input (Filled)"
    >
      <Input
        v-model="filledTextValue"
        placeholder="Enter text..."
      />
    </Variant>

    <Variant
      id="password"
      title="Password Input"
    >
      <Input
        v-model="passwordValue"
        type="password"
        placeholder="Enter password..."
      />
    </Variant>

    <Variant
      id="email"
      title="Email Input"
    >
      <Input
        v-model="emailValue"
        type="email"
        placeholder="Enter email..."
      />
    </Variant>

    <Variant
      id="number"
      title="Number Input"
    >
      <Input
        v-model="numberValue"
        type="number"
        placeholder="Enter number..."
      />
    </Variant>

    <Variant
      id="url"
      title="URL Input"
    >
      <Input
        v-model="urlValue"
        type="url"
        placeholder="Enter URL..."
      />
    </Variant>

    <Variant
      id="disabled"
      title="Disabled Input"
    >
      <Input
        v-model="filledTextValue"
        placeholder="This input is disabled"
        disabled
      />
    </Variant>

    <Variant
      id="readonly"
      title="Readonly Input"
    >
      <Input
        v-model="filledTextValue"
        placeholder="This input is readonly"
        readonly
      />
    </Variant>

    <Variant
      id="with-classes"
      title="With Custom Classes"
    >
      <Input
        v-model="textValue"
        placeholder="Custom styled input"
        class="border-primary-500 dark:border-primary-400"
      />
    </Variant>

    <Variant
      id="with-autofocus"
      title="With Autofocus"
    >
      <Input
        v-model="textValue"
        placeholder="This input has autofocus"
        autofocus
      />
    </Variant>
  </Story>
</template>
