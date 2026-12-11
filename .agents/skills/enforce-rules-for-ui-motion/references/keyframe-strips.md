# Keyframe Strips

A keyframe strip is one column of frames from one scenario, with a label above each frame. A pull request about motion shows two strips for each scenario: one from the merge base and one from the head. Both strips come from the same input, the same clock, the same crop, and the same scale.

[`scripts/keyframe-strips.mjs`](../scripts/keyframe-strips.mjs) makes the strips. Do the steps in order. Do not replace a step with your own method.

## 1. Choose the scenarios and the moments

- Write one scenario for each input sequence that the change affects. Give it a kebab-case `name` and a short title.
- Name each moment by the input: the phase of the hand and the time after the event. For example, `Drag 50%` or `Release +48 ms`.
- Include the rest state, the first frame after the input, the frames where the change shows, and the last frame of the motion.
- Use the same moments on both sides.

## 2. Choose the clock

| Every moving part is driven by | `clock` |
| --- | --- |
| JS timers or `requestAnimationFrame` | `'fake'`, the default |
| At least one CSS transition, CSS animation, Web Animation, or scroll | `'recording'` |

- The fake clock does not move CSS transitions or Web Animations. A fake-clock capture of CSS motion shows wrong frames.
- A fake-clock capture is exact, and a second run gives the same bytes. Start it from an input, not from page load.
- A recording runs at real speed. Each moment shows the last frame that the page painted at or before it.

## 3. Build the test page

Mount the real components. Do not draw a copy of them by hand.

For a component that a story in `packages/stage-ui` can import, including components of `@proj-airi/ui`:

1. Use a story that shows the state, or write a temporary `<name>.story.vue` next to the component. Use real props and real input.
2. Start the story server: `pnpm -F @proj-airi/stage-ui exec histoire dev --port 6006 --host 127.0.0.1`.
3. Open the story alone: `http://localhost:6006/ui/__sandbox.html?storyId=<story id>&variantId=<variant id>`.
   - The story id is the path of the story file from the package root, in kebab case. For example, `src/components/misc/example.story.vue` gives `src-components-misc-example-story-vue`.
   - The variant id is the `id` of the `<Variant>`.

For a route of stage-web, use the route URL of its dev server. For a motion that exists only in desktop windows, record it in Electron (step 8).

## 4. Prepare the merge base

```sh
base=$(git merge-base HEAD origin/main)
git worktree add --detach ../airi-keyframes-base "$base"
cd ../airi-keyframes-base
pnpm install --frozen-lockfile --ignore-scripts --prefer-offline
```

1. From the main checkout, copy the `dist` folder of each package that the branch does not change. A changed package keeps no build output of the head:

   ```sh
   for d in $(find packages server/packages services plugins -mindepth 2 -maxdepth 2 -type d -name dist); do
     git diff --quiet "$base"...HEAD -- "$(dirname "$d")" || continue
     [ -e "../airi-keyframes-base/$d" ] || cp -R "$d" "../airi-keyframes-base/$d"
   done
   ```

2. In the worktree, build each package that the branch changes and that has a build step, for example `pnpm -F @proj-airi/i18n build`.
3. Copy a temporary story to the same path in the worktree.
4. Start a second server in the worktree on another port, for example `pnpm --dir ../airi-keyframes-base -F @proj-airi/stage-ui exec histoire dev --port 6007 --host 127.0.0.1`.
5. After the upload in step 10, stop the server and remove the worktree.

## 5. Frame the strip and give it a backdrop

Both sides use the same frame and the same backdrop.

- Frame the motion only: every moving part at every moment, with even padding. Keep window frames, browser bars, the desktop, and other apps out.
- Measure the frame. Do not type it by estimate. A `clip.selector` gives the union of the boxes of the element over the whole run.
- A transparent page or window needs a plain solid backdrop. The script paints `background` behind every page. Its default is a light neutral gray.
- If the product shows the part on a known color, use that color as `background`.
- For Electron windows, put a solid backdrop window behind them, as template 7B does.

## 6. Write the scenario file

Keep the scenario file outside the repository, for example in `.vishot/<branch>/keyframes/`.

```js
export default {
  // Both sides use this viewport. The script captures at a device scale factor of 2.
  viewport: { width: 800, height: 520 },
  // The color behind a transparent page, for every scenario. A scenario can set its own `background`.
  background: { r: 245, g: 245, b: 245, a: 1 },
  scenarios: [
    {
      name: 'open-panel',
      // The script joins this path to --base and to --head.
      path: '__sandbox.html?storyId=<story id>&variantId=<variant id>',
      // A page expression that is true when the page can take input.
      ready: `!!document.querySelector('[data-testid="panel-trigger"]')`,
      // The element that holds every moving part. A dry run on the head page measures its box
      // at the start and at each frame. The crop is the union of these boxes plus the padding.
      clip: { selector: '[data-testid="panel-root"]', padding: 16 },
      // Optional. Brings the page to the start state before the clock starts.
      async prepare({ page }) {},
      // Fake clock: `advance(ms)` moves the clock, and `shot(label)` saves a frame.
      async run({ page, advance, shot }) {
        await shot('Rest')
        await page.click('[data-testid="panel-trigger"]')
        await advance(16)
        await shot('Press +16 ms')
        await advance(84)
        await shot('Press +100 ms')
        await advance(200)
        await shot('Press +300 ms')
      },
    },
    {
      name: 'fold-list',
      clock: 'recording',
      path: '__sandbox.html?storyId=<story id>&variantId=<variant id>',
      ready: `!!document.querySelector('[data-testid="fold-trigger"]')`,
      clip: { selector: '[data-testid="list-root"]', padding: 16 },
      // Recording: the script starts the screencast, runs the trigger, and records for durationMs.
      async trigger({ page }) {
        await page.click('[data-testid="fold-trigger"]')
      },
      durationMs: 900,
      // Each moment is in ms after the trigger starts.
      moments: [
        { at: 0, label: 'Press' },
        { at: 100, label: 'Press +100 ms' },
        { at: 300, label: 'Press +300 ms' },
        { at: 800, label: 'Press +800 ms' },
      ],
    },
  ],
}
```

- Send the real input with Playwright: `page.click()`, `page.mouse`, or `page.keyboard`. These work while the fake clock is paused.
- In a recording, time zero is the first real input event, from `pointerdown`, `keydown`, `wheel`, or `touchstart`. A trigger without input starts at the trigger call.
- Choose a `clip.selector` that holds every moving part, including the parts that appear later. Do not type a clip by estimate.
- A fixed clip `{ x, y, width, height }` is allowed only when a measured box cannot cover the motion.

## 7. Run the capture

```sh
node .agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs capture \
  --scenario .vishot/<branch>/keyframes/scenario.mjs \
  --base http://localhost:6007/ui/ \
  --head http://localhost:6006/ui/ \
  --out .vishot/<branch>/keyframes
```

- Before the capture, open each story URL once and wait until it renders. The first visit builds the story, which can take more than a minute.
- The script prints the measured clip of each scenario, then the path of each strip: `<name>-base.png` and `<name>-head.png`.
- If the Playwright Chromium is not installed, the script uses the local Chrome. Add `--channel chrome` to choose it directly.
- The script opens a new page for each scenario and side, so no state leaks from one capture into the next.

## 8. Record in Electron windows

When the motion exists only in desktop windows, record it in a Vishot Electron scenario. Build the head and the merge base of the app first: run `pnpm exec electron-vite build` in `apps/stage-tamagotchi`, and in the worktree of step 4.

| The motion is in | Template | Strip |
| --- | --- | --- |
| One window | 8A, a screencast of that window | `compose` |
| Several windows | 8B, a screen recording of the region that holds them | `extract`, then `compose` |

A screencast of one window shows half of a motion across windows. It also loses how the windows stack.

### 8A. One window

Copy this template, and change the window match, the trigger, the moments, and the clip:

   ```js
   // Records keyframes of one motion in an Electron window, and writes the frames and a manifest.
   import process from 'node:process'

   import { Buffer } from 'node:buffer'
   import { mkdirSync, writeFileSync } from 'node:fs'
   import { join } from 'node:path'

   const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

   async function pageFor(electronApp, test, timeout = 60_000) {
     const end = Date.now() + timeout
     while (Date.now() < end) {
       const page = electronApp.windows().find(candidate => test(candidate.url()))
       if (page)
         return page
       await sleep(300)
     }
     throw new Error(`No window matched: ${electronApp.windows().map(page => page.url()).join(', ')}`)
   }

   export default {
     id: 'keyframes',
     async run({ electronApp }) {
       const page = await pageFor(electronApp, url => url.includes('#/<route>'))
       await page.locator('[data-testid="trigger"]').waitFor({ state: 'visible', timeout: 30_000 })
       // The clip is the union of the boxes of the element that holds every moving part, at rest and after the motion.
       const boxes = [await page.locator('[data-testid="moving-root"]').boundingBox()]
       const moments = [
         { at: 0, label: 'Press' },
         { at: 100, label: 'Press +100 ms' },
         { at: 300, label: 'Press +300 ms' },
       ]

       const cdp = await page.context().newCDPSession(page)
       // A transparent window records as black.
       await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 245, g: 245, b: 245, a: 1 } })
       const recorded = []
       cdp.on('Page.screencastFrame', (frame) => {
         recorded.push({ at: frame.metadata.timestamp, data: frame.data })
         cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
       })
       await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
       await sleep(300)
       // Time zero is the real press. A click waits for its target first, so the time before it is too early.
       await page.evaluate(`(() => {
         window.__keyframeInputAt = new Promise((resolve) => {
           for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
             addEventListener(type, event => resolve((performance.timeOrigin + event.timeStamp) / 1000), { capture: true, once: true })
         })
       })()`)
       await page.locator('[data-testid="trigger"]').click()
       const startedAt = await page.evaluate('window.__keyframeInputAt')
       await sleep(900)
       await cdp.send('Page.stopScreencast')
       boxes.push(await page.locator('[data-testid="moving-root"]').boundingBox())
       const left = Math.min(...boxes.map(box => box.x)) - 16
       const top = Math.min(...boxes.map(box => box.y)) - 16
       const right = Math.max(...boxes.map(box => box.x + box.width)) + 16
       const bottom = Math.max(...boxes.map(box => box.y + box.height)) + 16
       const clip = { x: Math.floor(left), y: Math.floor(top), width: Math.ceil(right - left), height: Math.ceil(bottom - top) }

       // The screen at a moment shows the last frame at or before it.
       const out = process.env.KEYFRAMES_OUT
       mkdirSync(out, { recursive: true })
       const offsets = recorded.map(frame => ({ ms: (frame.at - startedAt) * 1000, data: frame.data }))
       const frames = moments.map(({ at, label }, index) => {
         const frame = offsets.findLast(item => item.ms <= at)
         if (!frame)
           throw new Error(`No frame at or before "${label}". Start the screencast earlier.`)
         const file = `${String(index).padStart(2, '0')}.png`
         writeFileSync(join(out, file), Buffer.from(frame.data, 'base64'))
         return { label, file }
       })
       const viewportWidth = await page.evaluate('innerWidth')
       writeFileSync(join(out, 'manifest.json'), JSON.stringify({ clip, viewportWidth, frames }, null, 2))
     },
   }
   ```

### 8B. Several windows

Copy this template, and change the window matches, the bounds, the trigger, and the frame count. It places the windows at fixed bounds, so both sides record the same region.

   ```js
   // Records one motion across Electron windows with a screen recording.
   // It writes the recording and the input time for `keyframe-strips.mjs extract`.
   import process from 'node:process'

   import { spawn } from 'node:child_process'
   import { mkdirSync, writeFileSync } from 'node:fs'
   import { join } from 'node:path'

   const out = process.env.KEYFRAMES_OUT
   // macOS only: the screen device of ffmpeg, from `ffmpeg -f avfoundation -list_devices true -i ""`.
   const screenDevice = process.env.KEYFRAMES_SCREEN ?? '0'
   const frameCount = 150
   const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

   async function pageFor(electronApp, test, timeout = 60_000) {
     const end = Date.now() + timeout
     while (Date.now() < end) {
       const page = electronApp.windows().find(candidate => test(candidate.url()))
       if (page)
         return page
       await sleep(300)
     }
     throw new Error(`No window matched: ${electronApp.windows().map(page => page.url()).join(', ')}`)
   }

   // Frame timestamps are wall-clock times, so they match the input time of the page.
   // With -copyts, -t counts from the epoch, so -frames:v limits the length.
   function recorderArgs(region) {
     const clock = ['-use_wallclock_as_timestamps', '1']
     const encode = ['-frames:v', String(frameCount), '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-copyts', '-fps_mode', 'passthrough']
     if (process.platform === 'darwin') {
       return ['-f', 'avfoundation', '-framerate', '60', '-capture_cursor', '0', '-pixel_format', 'nv12', ...clock, '-i', `${screenDevice}:none`, '-vf', `crop=${region.width}:${region.height}:${region.x}:${region.y}`, ...encode]
     }
     if (process.platform === 'win32') {
       return ['-f', 'gdigrab', '-framerate', '60', '-draw_mouse', '0', '-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.width}x${region.height}`, ...clock, '-i', 'desktop', ...encode]
     }
     return ['-f', 'x11grab', '-framerate', '60', '-draw_mouse', '0', '-video_size', `${region.width}x${region.height}`, ...clock, '-i', `${process.env.DISPLAY}+${region.x},${region.y}`, ...encode]
   }

   export default {
     id: 'keyframes-across-windows',
     async run({ electronApp }) {
       const page = await pageFor(electronApp, url => url.includes('#/<route of the window that takes the input>'))
       await page.locator('[data-testid="trigger"]').waitFor({ state: 'visible', timeout: 30_000 })

       // Place every window of the motion at fixed bounds. The region is their union, in screen pixels.
       const region = await electronApp.evaluate(({ BrowserWindow, screen }) => {
         const windowOf = route => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes(route))
         const placed = [
           [windowOf('<route of the first window>'), { x: 120, y: 120, width: 420, height: 560 }],
           [windowOf('<route of the second window>'), { x: 560, y: 120, width: 460, height: 700 }],
         ]
         for (const [window, bounds] of placed)
           window.setBounds(bounds)
         const boxes = placed.map(([window]) => window.getBounds())
         const scale = screen.getPrimaryDisplay().scaleFactor
         // H.264 needs even sizes.
         const even = value => Math.round(value * scale / 2) * 2
         const left = Math.min(...boxes.map(box => box.x))
         const top = Math.min(...boxes.map(box => box.y))
         const right = Math.max(...boxes.map(box => box.x + box.width))
         const bottom = Math.max(...boxes.map(box => box.y + box.height))
         // A solid backdrop window behind the app windows. Transparent windows then show it, never the desktop.
         const backdrop = new BrowserWindow({ x: left, y: top, width: right - left, height: bottom - top, frame: false, show: false, focusable: false, skipTaskbar: true, hasShadow: false, backgroundColor: '#f5f5f5' })
         backdrop.showInactive()
         for (const [window] of placed)
           window.moveTop()
         return { x: even(left), y: even(top), width: even(right - left), height: even(bottom - top) }
       })
       await sleep(1000)
       mkdirSync(out, { recursive: true })
       writeFileSync(join(out, 'region.json'), JSON.stringify(region))

       // ffmpeg cannot grab a Wayland screen. A person records the region with a ScreenCast portal recorder.
       const wayland = process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY)
       let closed = Promise.resolve(0)
       if (wayland) {
         console.info(`Record the region ${JSON.stringify(region)} with a ScreenCast portal recorder now.`)
         await sleep(10_000)
       }
       else {
         // ffmpeg writes its frame count to stdout. The input waits for the first frame, so the recording starts first.
         const ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-progress', 'pipe:1', ...recorderArgs(region), join(out, 'recording.mkv')])
         closed = new Promise(resolve => ffmpeg.on('close', resolve))
         await new Promise((resolve, reject) => {
           ffmpeg.stdout.on('data', (chunk) => {
             if (/frame=[1-9]/.test(chunk))
               resolve()
           })
           ffmpeg.on('close', code => reject(new Error(`ffmpeg exited with ${code} before its first frame`)))
         })
       }

       // Time zero is the real input, in the window that takes it.
       await page.evaluate(`(() => {
         window.__keyframeInputAt = new Promise((resolve) => {
           for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
             addEventListener(type, event => resolve((performance.timeOrigin + event.timeStamp) / 1000), { capture: true, once: true })
         })
       })()`)
       await page.locator('[data-testid="trigger"]').click()
       const inputAt = await page.evaluate('window.__keyframeInputAt')
       writeFileSync(join(out, 'input-at.txt'), String(inputAt))
       if (wayland)
         await sleep(3000)
       const code = await closed
       if (code !== 0)
         throw new Error(`ffmpeg exited with ${code}`)
     },
   }
   ```

Before you record, check the screen:

- The template puts a solid backdrop window behind the app windows. Check in the first frame that no desktop or other app shows.
- Move the system pointer out of the region. A recording can show it, even when ffmpeg is set to hide it.
- The app that runs ffmpeg needs the permission to record the screen. On macOS, this is the Screen Recording permission.
- Open the first frame of the recording, and check that the region holds every window of the motion.

### Run and make the strips

1. Run the scenario once for each build, with a separate `KEYFRAMES_OUT`. The other arguments follow [`use-vishot-with-electron`](../../use-vishot-with-electron/SKILL.md).

   ```sh
   KEYFRAMES_OUT=.vishot/<branch>/keyframes/head pnpm exec vishot capture <scenario.mjs> --target electron \
     --app-entrypoint ./apps/stage-tamagotchi/out/launcher/index.mjs --cwd . \
     --electron-executable "$PWD/apps/stage-tamagotchi/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" \
     --output-dir .vishot/<branch>/keyframes/vishot
   ```

   - For the merge base, pass the launcher and the `--cwd` of the worktree, and the Electron executable of the main checkout.
   - On Windows and Linux, pass the Electron executable under `node_modules/electron/dist` of the main checkout.

2. For 8B, pick the frames of the moments from the recording. Write the moments to a file, in ms after time zero:

   ```json
   [{ "at": 0, "label": "Press" }, { "at": 100, "label": "Press +100 ms" }, { "at": 300, "label": "Press +300 ms" }]
   ```

   ```sh
   node .agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs extract \
     --video .vishot/<branch>/keyframes/head/recording.mkv \
     --moments .vishot/<branch>/keyframes/moments.json \
     --input-at "$(cat .vishot/<branch>/keyframes/head/input-at.txt)" \
     --out .vishot/<branch>/keyframes/head
   ```

   - With ffmpeg on macOS, Windows, or X11, use `--input-at`. The recording and the input share the wall clock.
   - With a portal recorder on Wayland, crop the recording to the region. Encode the crop without loss, as the template does:

     ```sh
     ffmpeg -i <portal recording> -vf crop=<width>:<height>:<x>:<y> -fps_mode passthrough -c:v libx264 -qp 0 <cropped recording>.mkv
     ```

     Then use `--zero first-change`, and name the moments after the change, for example `Change +100 ms`.
   - `--zero first-change` takes the end of the first still run of 0.25 s or longer. The ffmpeg `freezedetect` filter finds it with its default noise limit. So the noise of a lossy recording is not a change.
   - A loop in the crop, such as an idle animation, breaks `--zero first-change`. Pause the loop or crop it out.
   - `extract` stops with an error when a moment has no frame at or before it. Then start the recording earlier.
   - A screen recording shows a change one or two frames later than the page renders it. Compare it only with another screen recording.

3. Make one strip for each side:

   ```sh
   node .agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs compose \
     --frames .vishot/<branch>/keyframes/head/manifest.json \
     --out .vishot/<branch>/keyframes/<name>-head.png
   ```

   For 8A, use the clip of the head on both sides. Copy it into the base manifest before you compose the base strip.

## 9. Check the strips

- Open every strip. Each frame shows what its label says, and the two sides share labels, crop, and scale.
- A thin or faint line must stay visible after the pull request page scales the image down. If it fades, crop tighter and capture again.
- If a frame is blank or shows the wrong state, fix the scenario and capture again. Do not edit the image.

## 10. Put the strips in the pull request

1. Push the commit that the strips show.
2. Upload each strip with [`upload-github-attachment`](../../upload-github-attachment/SKILL.md).
3. Put the strips under `## Visual changes`, one pair of rows for each scenario:

   ```markdown
   ## Visual changes

   Frames of a test page with the real components and geometry, on `main` and on this branch. Both ran the same input on a fake clock. <What each color, box, or line in the frames means.>

   | Before | After |
   |---|---|
   | ![](<base strip URL>) | ![](<head strip URL>) |
   | <Scenario title> | <Scenario title> |
   ```

   - For a recording, write "at real speed" in place of "on a fake clock".
   - In the verification section, name the clock and the moments of each scenario.
4. Stop the servers and remove the worktree of step 4. Delete the scenario files and the recordings.
