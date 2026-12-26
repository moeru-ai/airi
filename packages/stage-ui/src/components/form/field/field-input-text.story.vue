<script setup lang="ts">
import { FieldInput } from '@proj-airi/ui'
import { ref } from 'vue'

const textValue = ref('')
const passwordValue = ref('secret-password')
const emailValue = ref('user@example.com')
</script>

<template>
  <Story
    title="Field Input"
    group="form"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="text-empty"
      title="Text Input (Empty)"
    >
      <FieldInput
        v-model="textValue"
        label="Text Input"
        description="A basic text input field"
        placeholder="Enter text..."
      />
    </Variant>

    <Variant
      id="password"
      title="Password Input"
    >
      <FieldInput
        v-model="passwordValue"
        label="Password"
        description="A password input field"
        placeholder="Enter password..."
        type="password"
      />
    </Variant>

    <Variant
      id="email"
      title="Email Input"
    >
      <FieldInput
        v-model="emailValue"
        label="Email Address"
        description="An email input field"
        placeholder="Enter email..."
        type="email"
      />
    </Variant>

    <Variant
      id="required"
      title="Required Input"
    >
      <FieldInput
        v-model="textValue"
        label="Required Field"
        description="This field is required"
        placeholder="Enter value..."
        required
      />
    </Variant>

    <Variant
      id="not-required"
      title="Optional Input"
    >
      <FieldInput
        v-model="textValue"
        label="Optional Field"
        description="This field is optional"
        placeholder="Enter value..."
        :required="false"
      />
    </Variant>
  </Story>
</template>
