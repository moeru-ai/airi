# `@proj-airi/stage-ui-layer2d`

Layer2D scene rendering for 2D layered avatars in `.l2d` archives.

[Layer2D](https://layer2d.com) draws a character from layered artwork with WebGL2 inverse-grid deformation and spring chains.
A model is one `.l2d` ZIP archive with a manifest, rig data, textures, an optional portrait preview, and SHA-256 checksums.

## What it does

- Loads a `.l2d` archive from a blob URL or an HTTP(S) URL.
- Draws the model on a transparent WebGL2 canvas with `preserveDrawingBuffer` enabled.
- Moves the mouth with played speech through AEIOU phoneme analysis.
- Turns the head and eyes toward the pointer. When the pointer stops, the eyes make small movements.
- Blinks at uneven intervals and runs gentle idle motion.
- Shows a matching expression when AIRI emits an emotion.
- Reports a tap on the head or the body of the character.
- Shows the presence bubble next to the head while the character prepares a reply.
- Extracts the embedded portrait thumbnail of a `.l2d` file for the model picker.
- Keeps the scale, position, camera view, and idle setting for each model.

## How to use

```vue
<script setup lang="ts">
import { Layer2DScene } from '@proj-airi/stage-ui-layer2d'
</script>

<template>
  <Layer2DScene
    :model-src="modelUrl"
    :cursor-position="cursorPosition"
    :audio-context="audioContext"
    :connect-speech="connectSpeech"
    :presence="presence"
    @touch="onTouch"
  />
</template>
```

The scene exposes three functions:

| Function | Result |
| --- | --- |
| `canvasElement()` | The WebGL2 canvas of the model. |
| `captureFrame()` | A PNG of the scene and the model. |
| `setEmotion(emotion, intensity)` | Shows the matching expression for 3 seconds. `neutral` clears the face. |

## When to use it

Use Layer2D for a 2D character with a `.l2d` model.

Do not use it for Live2D, Spine, Tachie, VRM, or MMD models. Each format has its own package.
