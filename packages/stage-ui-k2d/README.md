# @proj-airi/stage-ui-k2d

This workspace renders local, curve-based K2D1 models on a transparent WebGPU canvas.
It includes a Vue scene, an independent preview and a thumbnail generator.

## Pointer and idle motion

The Vue scene blinks and follows the pointer. Pass client coordinates through `cursorPosition` to track a pointer outside the canvas.
The eyes move first. The head and body follow. When the window loses focus, the character looks ahead again.

Press the character and move at least five CSS pixels to drag it.
Release to return to the saved view. Dragging leaves the model settings unchanged.
Each primary press reads one alpha pixel from the rendered character. Transparent pixels and cancelled presses produce no reaction.
A tap emits `touch` with `pat` for the crown, `cheek` for the face or `shoulder` for the body.
The stage groups these events with the existing avatar touch handler.

The scene samples pose, blink and gestures on the same clock as speech.
It passes one arm and body snapshot to the engine each frame. Explicit `setLimbDrive` inputs take priority.
Thumbnails and direct calls to `player.draw()` have no automatic pointer or blink input.

## Desktop stage

In the Electron app, open **Settings** and select a K2D model for the character.
Use the grip to move the window. Dragging the character moves its pose within the window.
Right-click the character to open the app menu.

With **Keep on top**, clicks on empty pixels reach the window below.
**Hide on hover** also fades the character when the cursor comes within 25 CSS pixels.
Dragging, controls and resize borders keep pointer input. Wayland keeps the existing desktop restriction on click-through.

The desktop host uses `frameProbe` after a draw to sample the character before WebGPU presents the frame.
One read checks both the cursor and the fade area. Backgrounds appear in stage captures and stay outside the hit test.
If a read fails, the window keeps pointer input. If the GPU device disconnects, select **Retry** to reload the model.
The desktop settings window reads the main stage's model defaults. Use the web settings preview for layer editing.

## Import a model in AIRI

Open the character's model settings. Choose **Select model**, then **Import** and **K2D**.
Select one local `.k2d` file. You can also drop it on the picker, model library or web stage.
Pick the saved model to set it as the current character's default.
The web stage offers **Pick** in the import notification.

AIRI loads the renderer on demand. It validates the file and renders a transparent PNG before it saves either item.
If the preview fails, check WebGPU and available storage, then import the file again.
Each import gets separate settings, even when two files share a name.
Use **Reload model** to retry a saved model after a device failure.

The original file and preview stay in device storage. Character ZIP files cannot include K2D models.
Removing a local model removes its preview, settings and character references.

## Tune a model

The web settings panel updates the preview and saves controls per model on this device.
Layout uses fractions of the viewport for position. Opacity applies after the renderer combines the layers.
Motion sets tracking, breathing, blink frequency and lip sync. Test speech on the main stage.
Physics adjusts hair, inertia, damping, hem, ribbons and fringe shadows when the model has those parts.
**Reset this model** clears overrides for the current model. It keeps the imported file and layer draft.

For a custom scene, pass overrides through the `settings` prop. The `/settings` entry exports the limits and defaults.
Use `player.configure(overrides)` to replace the settings on a custom player.
A custom host owns frame pacing and sets the opacity of the displayed canvas.

## Edit a copy

In the web preview, open **Layers** and choose a part. Use **Apply to draft** to rebuild the preview.
The editor accepts PNG and WebP replacements with the original pixel dimensions.
A hue shift bakes the selected iris or pupil texture into a PNG.
Attachments can follow an existing arm or the hem. Arm and cloth groups support local motion gains.
The renderer owns the visibility and opacity of masks, expression layers and fringe shadows.

**Undo** keeps up to 12 revisions within a 64 MiB texture budget. **Restore original** drops all edits.
Before leaving or switching models, choose **Export copy**. Import that file to save the edited model in AIRI.
Layout, motion and physics sliders stay in AIRI. The copy includes only applied layer edits.
The `/writer` entry validates the rebuilt container and its bindings. Untouched textures keep their original bytes.
The writer retains unknown JSON fields as data. The runtime reads only its validated fields.

## Preview a file

Run `pnpm -F @proj-airi/stage-ui-k2d dev --host 127.0.0.1`.
Open the local address in a WebGPU browser and select a `.k2d` file.
The buttons pause, resume and unload the model. The K2D1 story uses the same preview.

For two players, run `pnpm -F @proj-airi/stage-ui exec histoire dev --host 127.0.0.1`.
Open **Graphics → K2D → Shared device** and select a different file on each side.
Pause one player, then unload it. Check that the other player keeps moving.

## Use the scene

Give `K2D` a local `File`, an optional `paused` flag and a CSS size.
Bind `v-model:state` to observe `pending`, `loading` and `mounted`.
The scene emits `ready` with the player and `error` on failure.
Use `canvasElement()` to read the canvas and `captureFrame()` for a PNG blob.

The scene owns the player, the frame clock and cleanup. Use its player for parameter changes only.
If you run a custom loop, import `K2DStagePlayer` from the `/player` entry instead.
Call `fromBytes(canvas, bytes, { signal, onDeviceLost })` with a dedicated canvas.
Set the parameters, call `update(deltaSeconds)` and then call `draw()` once per frame.
The player caps the pending step at 50 ms. Resume with a zero delta.
Call `dispose()` before reusing the canvas. Reload the file after device loss.

## Speech and expressions

The main stage samples the current speech output once per K2D frame.
The settings preview and thumbnails have no audio connection.
During playback, speech controls mouth opening and width. An expression still controls mouth form.
When playback stops, the mouth closes over 120 ms. Pausing the scene clears its vowel history.
If lip sync fails, speech continues. AIRI retries on the next response.

For a custom player, pass a `K2DSpeechSource` to `draw(speech)`. Reset the source when the loop stops.
Return a closed frame for silence within a clip. Return `undefined` after release.
The driver uses a shorter analysis window above 48 kHz to keep the input within the worklet budget.

Call `setEmotion(name, intensity, durationMs)` on the mounted scene or player.
Intensity ranges from 0 to 1. The default hold lasts 1500 ms, between a 150 ms transition and a 350 ms release.
A new cue starts from the current pose. Use `neutral` for early release.
The local presets are `neutral`, `happy`, `sad`, `angry`, `surprised`, `shy`, `excited` and `sleepy`.
AIRI maps the ACT cue `awkward` to `shy`. The cues `think`, `question` and `curious` keep separate poses.
ACT cannot request `shy`, `excited` or `sleepy` by name.

Simple curve mouths use the existing closed and open textures.
They have no separate jaw, mouth corners or five independent vowel shapes. Blush requires a matching expression layer.

## Supported data

The `/format` entry checks the K2D1 header, JSON, layer ranges and texture headers.
The runtime accepts the live2d-skill true3d curve layout, static PNG and WebP textures.
It rejects key shapes, P2L mouths and nonempty rigid pin maps.
It ignores unrecognized metadata and embedded voice or script fields.
Keep layer conventions and fit corrections in `src/format/bindings.ts`.

The file limit is 64 MiB. JSON can use 2 MiB.
The player accepts up to 256 layers and 33,554,432 pixels across textures.
Each dimension can reach 8192 pixels.

Use a different renderer for Cubism, VRM, Spine and MMD.
This package has no storage, speech service or WebGL fallback.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Import fails before the preview appears | Check the format and size limits above. Select the original binary file, without an HTML or ZIP wrapper. |
| WebGPU is unavailable | Open a secure origin or localhost. Check browser hardware acceleration and adapter availability. |
| The desktop stage reports device loss | Select **Retry**. If it fails again, switch models and check the graphics driver. |
| A preview works but saving fails | Check available site storage. Keep the source file before clearing browser data. |
| The character stutters at high pixel density | Reduce the model's render scale or set its frame limit. Reset the model to restore defaults. |
| The mouth stays closed in settings | Test playback on the main stage. Check speech output and mute settings. |

Validation covers Chrome and the Windows Electron app. Other desktop platforms, mobile devices and mixed-DPI window transfers need separate checks.
The web service worker caches the engine on first use. After a web update, the first K2D load needs access to the AIRI server.

## Resource ownership

Players in one renderer process share a WebGPU device. Each player owns its canvas, textures, readback buffers and mesh buffers.
The engine reserves position data for all meshes and uniform slots for the complete draw list, including masks and optional effects.
It reuses both allocations across frames. A resize replaces the mask target. Only a layer pass needs a second target.

In development, inspect `resources` in `src/runtime/resources.ts` after pending decodes finish.
After the last player unloads, bitmap, texture and buffer counts return to zero. The shared device can remain available.
Buffer bytes count requested allocations. Driver memory and presentation timing require separate measurements.

## Verify

Run `pnpm -F @proj-airi/stage-ui-k2d typecheck` and `pnpm -F @proj-airi/stage-ui-k2d exec vitest run`.
The browser tests use Chromium. Set `AIRI_TEST_CHROMIUM_PATH` to select an existing executable.
Keep private models and reference images outside the repository.

## License

The engine, shaders, physics and parameter mapping adapt the [live2d-skill](https://github.com/FlowerMaster/live2d-skill) runtime.
Its WebGPU stage comes from [Live2D Forge](https://github.com/pengx17/live2d-forge).
Both projects use the `.k2d` extension. This player supports curve-based K2D1 files only. K2D2 files from current Forge builds require a different player.

See [LICENSE.txt](./LICENSE.txt) for both MIT notices. Bundled players retain the text in `K2DStagePlayer.license`.
The engine license grants no rights to redistribute a model or its textures.
