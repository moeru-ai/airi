# `@proj-airi/model-driver-lipsync`

This package reads mouth poses from speech with Pyoko. The caller owns playback. Each renderer writes the pose to its model.

## Choose an entry

- The package root exports the `LipSync` sampler type, the Pyoko `Frame` type and the release blend. It works without Web Audio.
- `/runtime` creates a muted analysis branch for a browser audio graph. Vite serves the worklet and the WASM model.
- `/system-audio` manages desktop capture, the input meter and the volume threshold for Live2D devtools.

## Analyze a speech mix

Use a running `AudioContext` and a `speechMix` node that already feeds an output in that context.
The tap mutes its own output, so the mix plays only once.

```ts
import type { LipSync } from '@proj-airi/model-driver-lipsync'

import { createLipSyncTap } from '@proj-airi/model-driver-lipsync/runtime'

const tap = await createLipSyncTap(audioContext)
speechMix.connect(tap.node)

const sample: LipSync = () => {
  const frame = tap.latest
  return frame?.tick ? frame : undefined
}
```

Pyoko reports tick zero while idle. When the context stops running, `tap.latest` returns `undefined`.

## Read a pose

Call `sample()` once per render frame. A missing frame lets the renderer release the mouth to its base pose.
A frame with zero vowels keeps the mouth closed during speech.

- Live2D uses `open` and `form` for `ParamMouthOpenY` and `ParamMouthForm`.
- VRM uses `vowels` in the order `aa`, `ih`, `ou`, `ee`, `oh`.
- MMD uses the same weights in the order あ, い, う, え, お.

Pyoko includes speech strength and lip closure in the weights. Do not normalize them or apply those factors again.

## Reuse or dispose of the tap

Disconnect the analysis branch with `speechMix.disconnect(tap.node)`.
Before connecting a new source, await `tap.reset()` to discard the previous audio.
After the last use, call `tap.dispose()`. The caller owns the context.
