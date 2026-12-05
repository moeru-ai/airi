# `@proj-airi/stage-ui-catchlight`

Catchlight scene rendering for 2D characters that move by mesh deformation.

[Catchlight](https://github.com/hyperlogue/catchlight) draws a character from layered artwork.
A model is one `.clm` file. The file holds the artwork, the rig, the expressions, and the clips.

## What it does

- Loads a `.clm` file from a blob URL or an HTTP(S) URL.
- Draws the model on a transparent canvas with WebGPU, or with WebGL2 when the browser has no WebGPU.
- Moves the mouth with the played speech.
- Turns the eyes and the head to the pointer. When the pointer does not move, the eyes make small movements.
- Blinks at uneven intervals.
- Shows the expression of the model that has the name of an AIRI emotion.
- Reports a tap on the head or the body of the character.
- Shows the presence bubble next to the head while the character prepares a reply.
- Tells whether a point of the canvas shows the model, for a window that passes clicks through.
- Draws a picture of a model for the model picker.
- Plays the idle clips of the model one after the other, in random order. An idle clip has a name that starts with `idle`.
- Keeps the scale, the position, and the idle setting for each model.

## How to use

```vue
<script setup lang="ts">
import { CatchlightScene } from '@proj-airi/stage-ui-catchlight'
</script>

<template>
  <CatchlightScene
    :model-src="modelUrl"
    :cursor-position="cursorPosition"
    :audio-context="audioContext"
    :connect-speech="connectSpeech"
    :presence="presence"
    @touch="onTouch"
  />
</template>
```

The scene exposes four functions:

| Function | Result |
| --- | --- |
| `canvasElement()` | The canvas of the model. |
| `captureFrame()` | A PNG of the scene and the model. |
| `setEmotion(emotion, intensity)` | Shows the expression for 3 seconds. `neutral` clears the face. |
| `isModelAtClientPoint(x, y, radius)` | `true` when the model draws near the point. |

Do not read pixels from the canvas. A WebGPU canvas gives a blank image outside the task that drew it.
Use `captureFrame()` for a picture and `isModelAtClientPoint()` for a hit test.

## Idle clips

A Catchlight clip plays in a loop. The scene has three idle modes:

| Mode | Result |
| --- | --- |
| `random` | Each time a loop ends, a different idle clip starts. This is the default. |
| `clip` | One clip plays in a loop. |
| `none` | No clip plays. |

The scene starts the next clip at the end of a loop. Make each idle clip start and end at the rest pose with no speed.
Then the change from one clip to the next shows no jump.

## When to use it

Use Catchlight for a 2D character with a `.clm` model.

Do not use it for Live2D, Spine, VRM, or MMD models. Each of these formats has its own package.
