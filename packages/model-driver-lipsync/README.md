# `@proj-airi/model-driver-lipsync`

Shared Pyoko lip-sync runtime and model-neutral mouth projection helpers for AIRI.

## What It Does

- Exposes the browser-only Pyoko `AudioWorklet` analyzer and observation helpers.
- Projects Pyoko frames to AEIOU weights and to Live2D mouth opening and form.
- Clears stale frames when audio playback stops or the worklet stops advancing.
- Shares mouth smoothing and release timing across renderers.
- Provides the Live2D lip-sync driver (`createLive2DLipSync`) with one `getMouth` read per render frame.

The package does not write weights to VRM expressions or MMD morphs. Each renderer owns that mapping.

## Exports

- `@proj-airi/model-driver-lipsync` / `@proj-airi/model-driver-lipsync/live2d`: the Live2D lip-sync driver.
- `@proj-airi/model-driver-lipsync/shared`: vowel types and pure `Frame` projection helpers.
- `@proj-airi/model-driver-lipsync/runtime`: the browser-only `AudioWorklet` analyzer (`createLipSyncAnalyzer`, `observeLipSync`).
- `@proj-airi/model-driver-lipsync/system-audio`: manages the captured audio stream and mouth meter for the Live2D devtools.

The shared entry has no Web Audio side effects. Node-based tools and tests can import it safely.

## How To Use It

```ts
import { createLipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import {
  neutralVowelWeights,
  projectVowels,
} from '@proj-airi/model-driver-lipsync/shared'

const analyzer = await createLipSyncAnalyzer(audioContext)
sourceNode.connect(analyzer.node)

const weights = { ...neutralVowelWeights }
projectVowels(analyzer.read(deltaSeconds), weights)
```

The caller owns the `AudioContext`, the source connection, and calling `analyzer.dispose()` when done.
Use `observeLipSync` to wait for the context to run and to release the connection when the renderer unmounts.

## When To Use It

- Use the root or `./live2d` entry when Live2D needs mouth opening driven by live audio.
- Use the shared entry when a renderer needs standard AEIOU weights.
- Use the runtime entry when browser code creates a Pyoko audio analyzer node.
- Keep renderer-specific expression and morph mappings in the renderer package.

## When Not To Use It

- Do not import the runtime entry from Node-only code (it requires a Vite browser build with `AudioWorklet` support).
- Do not add Vue, Three.js, VRM, or MMD dependencies to this package.
- Do not move renderer-specific model writes into the shared projection helpers.
