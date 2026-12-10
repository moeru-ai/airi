// Makes the keyframe strips of a pull request about motion.
// Read-only. It opens pages in a local browser and writes PNG files only.
//
// capture: runs each scenario of a scenario file twice, on the merge base page and on the head page,
// with the same input, the same clock, the same crop, and the same scale.
//   node <repo>/.agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs capture \
//     --scenario <file.mjs> --base <url> --head <url> --out <dir> [--channel chrome]
//   Output: <out>/<scenario name>-base.png and <out>/<scenario name>-head.png
//
// extract: picks the frames of the moments from a screen recording, for a motion across windows.
//   node <repo>/.agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs extract \
//     --video <recording> --moments <moments.json> (--input-at <seconds> | --zero first-change) --out <dir>
//   Output: <dir>/frames/*.png and <dir>/manifest.json, the input of compose.
//
// compose: makes one strip from frames that another tool recorded, for example a Vishot scenario.
//   node <repo>/.agents/skills/enforce-rules-for-ui-motion/scripts/keyframe-strips.mjs compose \
//     --frames <manifest.json> --out <file.png> [--channel chrome]
//
// The scenario file and the manifest formats are in references/keyframe-strips.md.

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { chromium } from 'playwright'

const usage = [
  'Usage:',
  '  keyframe-strips.mjs capture --scenario <file.mjs> --base <url> --head <url> --out <dir> [--channel chrome]',
  '  keyframe-strips.mjs extract --video <recording> --moments <moments.json> (--input-at <seconds> | --zero first-change) --out <dir>',
  '  keyframe-strips.mjs compose --frames <manifest.json> --out <file.png> [--channel chrome]',
].join('\n')

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'scenario': { type: 'string' },
    'base': { type: 'string' },
    'head': { type: 'string' },
    'frames': { type: 'string' },
    'video': { type: 'string' },
    'moments': { type: 'string' },
    'input-at': { type: 'string' },
    'zero': { type: 'string' },
    'out': { type: 'string' },
    'channel': { type: 'string' },
  },
})
const command = positionals[0]
const deviceScaleFactor = 2
// A still run of this length, about 15 frames at 60 fps, marks the rest before a change.
// The noise limit of a still frame is the default of the ffmpeg freezedetect filter.
const stillSeconds = 0.25
// The fake clock starts at a fixed time, so both sides read the same dates.
const clockStart = new Date('2026-01-01T00:00:00Z')
// Loading, the ready check, and the fonts share one deadline, and the fake clock pauses at it.
// The clock starts after the deadline, so the pause is ahead. Playwright cannot move a fake clock back.
const readyTimeoutMs = 60_000
const pauseTime = new Date(clockStart.getTime() + readyTimeoutMs)
// The color behind a transparent page, so no capture shows black or the desktop.
const defaultBackground = { r: 245, g: 245, b: 245, a: 1 }

// Resolves with the time of the first input event, in seconds since the epoch, like screencast timestamps.
const inputClockScript = `(() => {
  window.__keyframeInputAt = new Promise((resolve) => {
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
      addEventListener(type, event => resolve((performance.timeOrigin + event.timeStamp) / 1000), { capture: true, once: true })
  })
})()`
const inputTimeScript = `Promise.race([window.__keyframeInputAt, new Promise(resolve => setTimeout(() => resolve(null), 100))])`

async function launch() {
  if (values.channel)
    return chromium.launch({ channel: values.channel })
  try {
    return await chromium.launch()
  }
  catch {
    console.warn('The Playwright Chromium is not installed. The script uses the local Chrome.')
    return chromium.launch({ channel: 'chrome' })
  }
}

async function open(browser, viewport, url, scenario) {
  const deadline = Date.now() + readyTimeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  const page = await browser.newPage({ viewport, deviceScaleFactor })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: scenario.background ?? defaultBackground })
  if (scenario.clock !== 'recording')
    await page.clock.install({ time: clockStart })
  await page.goto(new URL(scenario.path ?? '', url).href, { timeout: remaining() })
  // Poll on a timer. The default poll waits for animation frames, which a paused clock stops.
  await page.waitForFunction(scenario.ready ?? 'document.readyState === "complete"', undefined, { polling: 100, timeout: remaining() })
  await page.waitForFunction('document.fonts.status === "loaded"', undefined, { polling: 100, timeout: remaining() })
  return page
}

async function captureOnFakeClock(browser, viewport, url, scenario) {
  const page = await open(browser, viewport, url, scenario)
  await page.clock.pauseAt(pauseTime)
  await scenario.prepare?.({ page })
  const frames = []
  await scenario.run({
    page,
    advance: ms => page.clock.runFor(ms),
    shot: async label => frames.push({ label, png: await page.screenshot({ clip: scenario.clip }) }),
  })
  await page.close()
  return frames
}

async function captureOnRecording(browser, viewport, url, scenario) {
  const page = await open(browser, viewport, url, scenario)
  await scenario.prepare?.({ page })
  const cdp = await page.context().newCDPSession(page)
  const recorded = []
  cdp.on('Page.screencastFrame', (frame) => {
    recorded.push({ at: frame.metadata.timestamp, data: frame.data })
    cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', {
    format: 'png',
    everyNthFrame: 1,
    maxWidth: viewport.width * deviceScaleFactor,
    maxHeight: viewport.height * deviceScaleFactor,
  })
  await page.waitForTimeout(300)
  // Time zero is the first real input event. A click waits for the target before it presses,
  // so the time before the trigger is too early. A trigger without input falls back to that time.
  await page.evaluate(inputClockScript)
  const triggeredAt = await page.evaluate('Date.now() / 1000')
  await scenario.trigger({ page })
  const startedAt = await page.evaluate(inputTimeScript) ?? triggeredAt
  await page.waitForTimeout(scenario.durationMs)
  await cdp.send('Page.stopScreencast')
  await page.close()

  // The screencast sends a frame only when the page paints.
  // The screen at a moment shows the last frame at or before that moment.
  const offsets = recorded.map(frame => ({ ms: (frame.at - startedAt) * 1000, data: frame.data }))
  return scenario.moments.map(({ at, label }) => {
    const frame = offsets.findLast(item => item.ms <= at)
    if (!frame)
      throw new Error(`No frame at or before "${label}" in ${scenario.name}. Start the screencast earlier.`)
    return { label, png: Buffer.from(frame.data, 'base64'), viewportWidth: viewport.width }
  })
}

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
}

/**
 * Stacks labeled frames in one column and saves it as a PNG.
 * A frame with `viewportWidth` holds the whole viewport, and the box crops it to the clip.
 * A frame without it is already cropped to the clip.
 */
async function compose(browser, frames, clip, path) {
  const page = await browser.newPage({ deviceScaleFactor })
  const cells = frames.map((frame) => {
    const source = `data:image/png;base64,${frame.png.toString('base64')}`
    const image = frame.viewportWidth
      ? `<div style="width:${clip.width}px;height:${clip.height}px;overflow:hidden;border-radius:6px"><img src="${source}" style="display:block;width:${frame.viewportWidth}px;margin:${-clip.y}px 0 0 ${-clip.x}px"></div>`
      : `<img src="${source}" style="display:block;width:${clip.width}px;border-radius:6px">`
    return `<div><div style="margin:0 0 5px 2px">${escapeHtml(frame.label)}</div>${image}</div>`
  })
  await page.setContent(`<body style="margin:0;font:600 13px/1.2 system-ui,sans-serif;color:#444"><div id="strip" style="display:inline-flex;flex-direction:column;gap:10px;padding:10px;background:#fff">${cells.join('')}</div></body>`)
  await page.waitForFunction('[...document.images].every(image => image.complete)')
  mkdirSync(dirname(path), { recursive: true })
  await page.locator('#strip').screenshot({ path })
  await page.close()
}

/**
 * Picks the frames of the moments from a screen recording, and writes them with a manifest for `compose`.
 * With `--input-at`, time zero is the input time in seconds since the epoch. The recording must carry
 * wall-clock timestamps, as `ffmpeg -use_wallclock_as_timestamps 1 ... -copyts` writes them.
 * With `--zero first-change`, time zero is the end of the first still run of at least `stillSeconds`,
 * as the ffmpeg freezedetect filter finds it. Its noise limit also holds for a lossy recording.
 */
function extractFromRecording() {
  const work = join(values.out, 'frames')
  mkdirSync(work, { recursive: true })
  const times = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', values.video])
    .toString()
    .trim()
    .split('\n')
    .map(Number)
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-copyts', '-i', values.video, '-fps_mode', 'passthrough', join(work, '%05d.png')])
  const files = readdirSync(work).filter(file => file.endsWith('.png')).sort()
  if (files.length !== times.length)
    throw new Error(`The recording has ${times.length} timestamps and ${files.length} frames.`)

  let zero
  if (values.zero === 'first-change') {
    // A still run before the input marks the rest, so the setup before it does not count.
    const detect = spawnSync('ffmpeg', ['-hide_banner', '-copyts', '-i', values.video, '-vf', `freezedetect=d=${stillSeconds}`, '-map', '0:v', '-f', 'null', '-'], { encoding: 'utf8' })
    const end = /freeze_end: ([\d.]+)/.exec(detect.stderr)
    if (!end)
      throw new Error(`No change follows a still run of ${stillSeconds} s. Start the recording earlier, and keep other motion out of the crop.`)
    zero = Number(end[1])
  }
  else {
    zero = Number(values['input-at'])
  }

  const moments = JSON.parse(readFileSync(values.moments, 'utf8'))
  const frames = moments.map(({ at, label }) => {
    // The screen at a moment shows the last frame at or before it.
    const index = times.findLastIndex(time => (time - zero) * 1000 <= at)
    if (index < 0)
      throw new Error(`No frame at or before "${label}". Start the recording earlier.`)
    return { label, file: join('frames', files[index]) }
  })
  const [width, height] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', values.video])
    .toString()
    .trim()
    .split(',')
    .map(Number)
  // The strip shows each pixel of the recording at the device scale factor of the compose page.
  const clip = { x: 0, y: 0, width: width / deviceScaleFactor, height: height / deviceScaleFactor }
  const manifest = join(values.out, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ clip, frames }, null, 2))
  console.info(manifest)
}

/**
 * Returns the crop of a scenario.
 * A `{ selector, padding }` clip comes from a dry run on the head page. The run reads the box of the element
 * at the start and at each frame, and the crop is the union of these boxes. Both sides use this crop.
 */
async function resolveClip(browser, viewport, scenario) {
  if (!scenario.clip.selector)
    return scenario.clip
  const page = await open(browser, viewport, values.head, scenario)
  const boxes = []
  // Read the box without waiting. An element that is not there yet adds no box.
  const measure = async () => {
    const box = await page.evaluate((selector) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect()
      return rect && rect.width && rect.height ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
    }, scenario.clip.selector)
    if (box)
      boxes.push(box)
  }
  if (scenario.clock === 'recording') {
    await scenario.prepare?.({ page })
    await measure()
    await scenario.trigger({ page })
    const end = Date.now() + scenario.durationMs
    while (Date.now() < end) {
      await measure()
      await page.waitForTimeout(16)
    }
  }
  else {
    await page.clock.pauseAt(pauseTime)
    await scenario.prepare?.({ page })
    await measure()
    await scenario.run({ page, advance: ms => page.clock.runFor(ms), shot: measure })
  }
  await page.close()
  if (!boxes.length)
    throw new Error(`No box for ${scenario.clip.selector} in ${scenario.name}`)

  const padding = scenario.clip.padding ?? 16
  const left = Math.max(0, Math.floor(Math.min(...boxes.map(box => box.x)) - padding))
  const top = Math.max(0, Math.floor(Math.min(...boxes.map(box => box.y)) - padding))
  const right = Math.min(viewport.width, Math.ceil(Math.max(...boxes.map(box => box.x + box.width)) + padding))
  const bottom = Math.min(viewport.height, Math.ceil(Math.max(...boxes.map(box => box.y + box.height)) + padding))
  const clip = { x: left, y: top, width: right - left, height: bottom - top }
  console.info(`${scenario.name}: clip ${JSON.stringify(clip)}`)
  return clip
}

if (command === 'capture' && values.scenario && values.base && values.head && values.out) {
  const { default: file } = await import(pathToFileURL(resolve(values.scenario)).href)
  const viewport = file.viewport ?? { width: 1280, height: 800 }
  const browser = await launch()
  for (const entry of file.scenarios) {
    const withBackground = { ...entry, background: entry.background ?? file.background }
    const scenario = { ...withBackground, clip: await resolveClip(browser, viewport, withBackground) }
    for (const [side, url] of [['base', values.base], ['head', values.head]]) {
      // A new page for each scenario and side, so no state leaks between captures.
      const frames = scenario.clock === 'recording'
        ? await captureOnRecording(browser, viewport, url, scenario)
        : await captureOnFakeClock(browser, viewport, url, scenario)
      const path = join(values.out, `${scenario.name}-${side}.png`)
      await compose(browser, frames, scenario.clip, path)
      console.info(path)
    }
  }
  await browser.close()
}
else if (command === 'extract' && values.video && values.moments && values.out && (values['input-at'] || values.zero === 'first-change')) {
  extractFromRecording()
}
else if (command === 'compose' && values.frames && values.out) {
  const manifest = JSON.parse(readFileSync(values.frames, 'utf8'))
  const frames = manifest.frames.map(frame => ({
    label: frame.label,
    png: readFileSync(resolve(dirname(values.frames), frame.file)),
    viewportWidth: manifest.viewportWidth,
  }))
  const browser = await launch()
  await compose(browser, frames, manifest.clip, values.out)
  await browser.close()
  console.info(values.out)
}
else {
  console.error(usage)
  process.exit(1)
}
