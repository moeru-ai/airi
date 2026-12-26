# Frame Checks

Use these methods to see a motion frame by frame. Choose the method by what drives the motion.

| The motion is driven by | Method |
| --- | --- |
| JS timers, `requestAnimationFrame`, or a spring in JS | Per-frame sampling, or the fake clock of the keyframe script |
| CSS transitions, CSS animations, or Web Animations | Per-frame sampling, or a screencast at real speed |
| Native scroll, snap, or momentum | A screencast at real speed |
| Several windows together | A screen recording of the region that holds every window |
| A screen recording that a person sends | Frame extraction with `ffmpeg` |

## Before you measure

- Make sure that the page renders. `requestAnimationFrame` and `ResizeObserver` must fire.
- A hidden or background window is throttled, and its numbers read zero. Record in a window in the foreground.
- Before you send synthetic input, keep the test window focused and in front.
- Do not measure in a window where a person is working.
- Make sure that the running build has your change. Some processes, such as the Electron main process, do not reload on save.
- Reproduce a fault in a real window. A simulated frame loop misses the real timing of a resize.
- Use isolated data, and block requests to outside services.
- A probe only records. It calls the original functions and changes no behavior. Delete it after use.
- Do not run an experiment in a build that another person tests, unless you tell them.

## Sample values per frame

Start the sampler, then send the real input with Playwright. A DOM `click()` skips the pointer events that some controls need.

```js
// Pass the sampler to page.evaluate() as a string. Some scenario bundlers rename inner functions.
const sampling = page.evaluate(`(async () => {
  const target = document.querySelector('[data-testid="moving-part"]')
  const rows = []
  const start = performance.now()
  await new Promise((resolve) => {
    const tick = () => {
      const box = target.getBoundingClientRect()
      const opacity = getComputedStyle(target).opacity
      rows.push([Math.round(performance.now() - start), Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height), opacity].join(' '))
      if (performance.now() - start < 600)
        requestAnimationFrame(tick)
      else
        resolve()
    }
    requestAnimationFrame(tick)
  })
  return rows.join('\\n')
})()`)
await page.click('[data-testid="trigger"]')
console.info(await sampling)
```

Read the rows:

- A value that changes much more in one frame than in the frames around it is a jump.
- A value that goes back is a rebound or a reverse.
- A value that changes after the motion ends is a late correction.
- A frame where the part is gone and nothing takes its place is a blank frame.
- Two visible elements for one item in the same frame are a ghost. Count every element of the item in each frame.
- To measure the delay from a press to the first change, record the input time with the frames.

Numbers miss small landing offsets. Capture the frames as images too.

## Record frames at real speed

Use the `capture` command of the keyframe script with `clock: 'recording'`. In an Electron window, use the recording template in [keyframe-strips.md](keyframe-strips.md).

- The screencast sends a frame only when the page paints. The screen at a moment shows the last frame at or before that moment.
- Acknowledge every frame with `Page.screencastFrameAck`, or the screencast stops.
- A transparent window records as black. Set a background with `Emulation.setDefaultBackgroundColorOverride` first.
- A recording shows the real feel. Judge whether a motion follows the hand from recorded frames.

## Record the screen

A screencast records one page. A motion across windows needs a recording of the screen, where the windows stack as they do for a person.

| Platform | Recorder | Time zero |
| --- | --- | --- |
| macOS | `ffmpeg -f avfoundation` | The input time of the page |
| Windows | `ffmpeg -f gdigrab` | The input time of the page |
| Linux on X11 | `ffmpeg -f x11grab` | The input time of the page |
| Linux on Wayland | A recorder that uses the ScreenCast portal, such as the desktop recorder or OBS Studio | The first change after a still run |

- With `-use_wallclock_as_timestamps 1` and `-copyts`, each frame keeps the wall-clock time when ffmpeg read it. The input time of the page uses the same clock.
- With `-copyts`, `-t` counts from the epoch and stops at once. Limit the length with `-frames:v`.
- On macOS, the screen device takes `-pixel_format nv12`. List the devices with `ffmpeg -f avfoundation -list_devices true -i ""`. The app that runs ffmpeg needs the Screen Recording permission.
- Mainline ffmpeg has no PipeWire screen grabber. On Wayland, crop the recording with the `crop` filter and a lossless encode, then use `extract --zero first-change`.
- Window bounds are in points. The recording is in pixels, so multiply the bounds by the scale factor of the display. Keep the width and height even for H.264.
- Open the first frame. Check that the crop holds every window of the motion.
- A transparent window shows what is behind it. Put a plain background behind the windows, and check that no private content shows.
- Start the recording at least half a second before the input. Keep other motion out of the crop.
- The recording can show the system pointer, even with `-capture_cursor 0` or `-draw_mouse 0`. Move the pointer out of the region before you record.

[keyframe-strips.md](keyframe-strips.md) gives the recording template for Electron windows on each platform.

## Slow down CSS motion

Slowing works only for CSS transitions, CSS animations, and Web Animations. It does not slow JS motion or scroll, so mixed motion falls apart on screen.

```js
// Hold every CSS and Web Animation at 120 ms.
for (const animation of document.getAnimations()) {
  animation.pause()
  animation.currentTime = 120
}
```

To slow all of them, send the CDP command `Animation.enable`, then `Animation.setPlaybackRate` with `{ playbackRate: 0.1 }`. Use a slowed run to look at one CSS motion. Judge the feel at real speed.

## Use the fake clock

- The Playwright clock moves `Date`, timers, `requestAnimationFrame`, and `performance.now()`. It does not move CSS transitions or Web Animations.
- Install the clock before the page loads. Pause it before the input, then advance it in steps of one frame.
- Use the fake clock to place frames. Measure absolute durations on the real clock.
- A loop that runs from page load depends on the load time. Start each scenario from an input.

## Extract frames from a screen recording

```sh
ffprobe -v error -show_entries format=duration:stream=width,height,r_frame_rate -of compact recording.mov
ffmpeg -i recording.mov -fps_mode passthrough frames/%05d.png
```

- `-fps_mode passthrough` keeps every frame. An `ffmpeg` older than 5.1 uses `-vsync 0` instead.
- For a long recording, build a timeline first: `ffmpeg -i recording.mov -vf fps=4 timeline/%04d.png`.
- Look at the frames around the fault, then read the code.

## Keep a fault of one frame as evidence

Freeze the frame loop right after the event, then capture the screen. State that the frame counts come from the loop before the freeze.

## Electron windows

- Connect to a window over its remote debugging port, as [`agent-browser-electron`](../../agent-browser-electron/SKILL.md) describes.
- Alternatively, run a Vishot Electron scenario, as [`use-vishot-with-electron`](../../use-vishot-with-electron/SKILL.md) describes.

## Tests

- Assert geometry only after the transition ends. Do not assert a value in the middle of an animation on the real clock.
- Before you trust a regression test, make it fail on the old logic.
- Test the logic of a motion as pure functions with explicit times, as [`enforce-rules-for-ui-tests`](../../enforce-rules-for-ui-tests/SKILL.md) describes.

## Measure the cost

- Record the frame intervals during the motion. Compare them with a baseline page that lacks the change.
- Find the work with a CPU profile. Script-duration metrics can miss work.
- Under heavy machine load, treat frame rates as a reference only. Measure again.

## Decide the result

- A fix holds when the frames show that the fault is gone. Run the same check on the old code as a control.
- Automated checks prove behavior, not design quality. Look at the frames yourself.
- Report a state that automation cannot reach, such as a real hover or a native blur, as unverified.
