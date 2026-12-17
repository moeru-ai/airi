import type { Point, StageInteraction } from '../driver/interaction'
import type { K2DModel } from '../format/k2d-bundle'
import type { K2DEmotion } from './emotions'
import type { K2DSpeechSource, LimbDrive, ParameterId } from './parameters'
import type { K2DSettings, K2DSnapshot, Overrides, Setting } from './settings'

import license from '../../LICENSE.txt?raw'

import { createK2DEngine } from '../assets/js/engine'
import { createWebGPURenderer } from '../assets/js/webgpu-renderer'
import { locateTouch } from '../driver/interaction'
import { compileBindings } from '../format/bindings'
import { maxFileBytes, parseK2DBundle } from '../format/k2d-bundle'
import { AlphaReader, alphaRegion } from './alpha-reader'
import { StageParameters } from './parameters'
import { resolveSettings } from './settings'
import { withTextures } from './textures'

interface PlayerOptions {
  signal?: AbortSignal
  onDeviceLost?: () => void
}

/** One canvas and model. The caller owns the frame clock and must dispose the player. */
export class K2DStagePlayer {
  /** Keep the upstream notice with the engine in minified builds. */
  static readonly license = license

  readonly layerCount: number
  readonly snapshot: K2DSnapshot
  private settings: K2DSettings
  private readonly baseSway: number
  private readonly baseInertia: number
  view = { x: 0, y: 0, zoom: 1 }
  private readonly params: StageParameters
  private drive: LimbDrive | null = null
  private offset = { x: 0, y: 0 }
  private elapsedMs = 0
  private pendingSeconds: number | undefined = 0
  private hasDrawn = false
  private advanced = true
  private acting = true
  private disposed = false
  private readonly pressReader: AlphaReader
  private readonly hoverReader: AlphaReader

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly engine: ReturnType<typeof createK2DEngine>,
    private readonly gpu: Awaited<ReturnType<typeof createWebGPURenderer>>,
    model: K2DModel,
  ) {
    this.layerCount = model.layers.length
    this.pressReader = new AlphaReader(gpu.device, gpu.context)
    this.hoverReader = new AlphaReader(gpu.device, gpu.context)
    this.params = new StageParameters(model.params)
    engine.tune.sway *= 1.28
    engine.tune.inertia *= 1.32
    this.baseSway = engine.tune.sway
    this.baseInertia = engine.tune.inertia
    this.settings = resolveSettings({}, engine.fringeShade)
    const unavailable: Setting[] = []
    if (!engine.phys.SWAY_INST.length)
      unavailable.push('hair', 'damping')
    if (!engine.phys.SWAY_INST.length && !engine.phys.PHYS.length)
      unavailable.push('inertia')
    if (!model.layers.some(layer => layer.dressHem || layer.path === '下装'))
      unavailable.push('cloth')
    if (!engine.phys.PHYS.length && !model.layers.some(layer => layer.name.startsWith('リボン2')))
      unavailable.push('ribbon')
    if (!engine.fringeShade.enabled)
      unavailable.push('shadow', 'softness')
    this.snapshot = { defaults: this.settings, unavailable, layers: this.layerCount }
    engine.reset()
  }

  configure(overrides: Overrides) {
    const defaults = this.snapshot.defaults
    const values = resolveSettings(overrides, { strength: defaults.shadow, softness: defaults.softness })
    this.settings = values
    this.view.zoom = values.zoom
    this.engine.tune.sway = this.baseSway * values.hair
    this.engine.tune.inertia = this.baseInertia * values.inertia
    const { breath, cloth, ribbon, damping } = values
    Object.assign(this.engine.user, { breath, cloth, ribbon, damping })
    Object.assign(this.engine.fringeShade, { strength: values.shadow, softness: values.softness })
  }

  /** Read a local file within the same size limit as the bundle parser. */
  static async fromFile(canvas: HTMLCanvasElement, file: File, options: PlayerOptions = {}) {
    options.signal?.throwIfAborted()
    if (file.size > maxFileBytes)
      throw new RangeError('K2D_FILE_LIMIT')
    return this.fromBytes(canvas, new Uint8Array(await file.arrayBuffer()), options)
  }

  /** Validate local bytes before reserving textures or configuring the canvas. */
  static async fromBytes(canvas: HTMLCanvasElement, bytes: Uint8Array, options: PlayerOptions = {}) {
    const { signal, onDeviceLost } = options
    signal?.throwIfAborted()
    const bundle = parseK2DBundle(bytes)
    const model = bundle.model
    const bindings = compileBindings(model)
    if (!('gpu' in navigator) || !navigator.gpu)
      throw new Error('WebGPU is required')
    return withTextures(bundle, signal, async (images) => {
      let instance: K2DStagePlayer | undefined
      const gpu = await createWebGPURenderer(canvas, signal, () => {
        instance?.dispose()
        onDeviceLost?.()
      }).catch((cause: unknown) => {
        signal?.throwIfAborted()
        throw new Error('K2D_WEBGPU', { cause })
      })
      try {
        signal?.throwIfAborted()
        const layers = model.layers.map((layer, index) => ({ ...layer, img: images[index] }))
        const engine = createK2DEngine(canvas, gpu, { ...model, layers }, bindings)
        instance = new K2DStagePlayer(canvas, engine, gpu, model)
        return instance
      }
      catch (error) {
        gpu.dispose()
        throw error
      }
    })
  }

  setParameter(id: ParameterId, value: number) {
    this.params.set(id, value)
  }

  setEmotion(name: K2DEmotion, intensity = 1, durationMs?: number) {
    this.params.emotion.setEmotion(name, intensity, durationMs)
  }

  setLimbDrive(drive: LimbDrive | null) {
    if (drive && Object.values(drive).some(value => typeof value === 'number' && !Number.isFinite(value)))
      throw new RangeError('K2D_INVALID_DRIVE')
    this.drive = drive ? { ...drive } : null
  }

  setAdvanced(enabled: boolean) {
    this.advanced = enabled
    const strength = Number(enabled)
    Object.assign(this.engine.user, { sway: strength, body: strength, puru: strength })
  }

  setActingEnabled(enabled: boolean) {
    this.acting = enabled
  }

  wind(x: number, y: number) {
    if (!this.disposed && Number.isFinite(x) && Number.isFinite(y))
      this.engine.phys.setWind(x, y)
  }

  applyDrag(dxPx: number, dyPx: number, deltaSeconds = 1 / 60) {
    if (!this.disposed && [dxPx, dyPx, deltaSeconds].every(Number.isFinite))
      this.engine.applyDragDelta(dxPx, dyPx, deltaSeconds)
  }

  /** Accumulate at most 50 ms between draws, including after a stall. */
  update(deltaSeconds: number) {
    if (!this.disposed && Number.isFinite(deltaSeconds))
      this.pendingSeconds = Math.min(0.05, (this.pendingSeconds ?? 0) + Math.max(0, deltaSeconds))
  }

  private syncView() {
    // A detached preview has a fixed pixel size and no CSS box.
    const attached = this.canvas.isConnected
    const rect = attached ? this.canvas.getBoundingClientRect() : this.canvas
    const width = Math.max(2, rect.width)
    const height = Math.max(2, rect.height)
    const dimension = Math.min(8192, this.gpu.device.limits.maxTextureDimension2D)
    const ratio = attached ? Math.min(window.devicePixelRatio || 1, 2) : 1
    const scale = Math.min(ratio * this.settings.renderScale, dimension / Math.max(width, height), Math.sqrt(8388608 / (width * height)))
    const w = Math.max(2, Math.round(width * scale))
    const h = Math.max(2, Math.round(height * scale))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    const { VIEW, VIEW0 } = this.engine
    VIEW.half = VIEW0.half * 1.14 / Math.max(0.25, this.view.zoom || 1)
    const units = 2 * VIEW.half / height
    VIEW.cx = VIEW0.cx - (width * this.settings.x + this.view.x + this.offset.x) * units
    VIEW.cy = VIEW0.cy - (height * this.settings.y + this.view.y + this.offset.y) * units
    return { width, height, units, left: 'left' in rect ? rect.left : 0, top: 'top' in rect ? rect.top : 0 }
  }

  private projectFace(box: ReturnType<K2DStagePlayer['syncView']>) {
    const { VIEW } = this.engine
    const { eye, chin, radius } = this.engine.faceGeometry()
    const project = (point: Point) => ({
      x: box.left + box.width / 2 + (point.x - VIEW.cx) / box.units,
      y: box.top + box.height / 2 + (point.y - VIEW.cy) / box.units,
    })
    return { ...project(eye), chin: project(chin), radius: Math.max(1, radius / box.units) }
  }

  /** Read the final character before presentation. The mask also contains shadow data. */
  async sampleAlpha(point: Point, radius: number) {
    if (this.disposed || !this.hasDrawn)
      return
    const region = alphaRegion(this.canvas, point, radius)
    if (!region)
      return
    const settings = this.settings
    const hit = await this.hoverReader.read(region, settings.opacity)
    if (!this.disposed && settings === this.settings)
      return hit
  }

  async hitTest(point: Point) {
    if (this.disposed || !this.hasDrawn || !this.settings.opacity)
      return
    const region = alphaRegion(this.canvas, point, 0)
    if (!region)
      return
    const box = this.canvas.getBoundingClientRect()
    const face = this.projectFace({
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
      units: 2 * this.engine.VIEW.half / box.height,
    })
    const hit = await this.pressReader.read(region, this.settings.opacity)
    if (!this.disposed && hit?.exact)
      return locateTouch(point, face)
  }

  /** Consume the pending step once, even when several consumers request a draw. */
  draw(speech?: K2DSpeechSource, interaction?: StageInteraction) {
    if (this.disposed || this.pendingSeconds === undefined)
      return
    const box = this.syncView()
    const deltaSeconds = this.pendingSeconds
    this.pendingSeconds = undefined
    this.elapsedMs += deltaSeconds * 1000
    const pose = this.params.sample(deltaSeconds, speech, this.settings.lipSync)
    const motion = interaction?.sample(deltaSeconds, this.projectFace(box), pose, this.settings)
    if (motion && interaction) {
      const offset = interaction.offset
      this.engine.VIEW.cx -= (offset.x - this.offset.x) * box.units
      this.engine.VIEW.cy -= (offset.y - this.offset.y) * box.units
      this.offset = offset
      if (motion.reaction)
        this.engine.triggerActing(motion.reaction.zone, motion.reaction.side)
      if (motion.dx || motion.dy)
        this.applyDrag(motion.dx, motion.dy, deltaSeconds)
    }
    const autoDrive = !!motion && this.advanced && !this.drive
    this.engine.stepExternal(deltaSeconds, this.elapsedMs, {
      ...pose,
      pointerActive: motion?.pointerActive,
      autoDrive,
      idle: this.advanced,
      acting: this.advanced && this.acting,
      limbDrive: this.drive ?? (autoDrive ? motion?.drive : null),
    })
    this.hasDrawn = true
    return motion?.reaction
  }

  /** Repaint the current pose without advancing time. */
  async captureFrame() {
    if (this.disposed)
      return null
    if (!this.hasDrawn) {
      this.draw()
    }
    else {
      this.syncView()
      this.engine.paint()
    }
    if (this.settings.opacity !== 1) {
      const image = new OffscreenCanvas(this.canvas.width, this.canvas.height)
      const context = image.getContext('2d')
      if (!context)
        return null
      context.globalAlpha = this.settings.opacity
      context.drawImage(this.canvas, 0, 0)
      return image.convertToBlob()
    }
    return new Promise<Blob | null>(resolve => this.canvas.toBlob(resolve, 'image/png'))
  }

  dispose() {
    if (this.disposed)
      return
    this.disposed = true
    this.pressReader.dispose()
    this.hoverReader.dispose()
    this.gpu.dispose()
  }
}
