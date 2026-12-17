import type { K2DModel } from './k2d-bundle'

import { compileBindings } from './bindings'
import { matchesTexture, maxFileBytes, parseK2DBundle } from './k2d-bundle'

type Layer = K2DModel['layers'][number]
interface Texture { bytes: Uint8Array, mime: Layer['mime'] }

export interface LayerEdit {
  hidden?: boolean
  opacity?: number
  binding?: 'hem' | -1 | 1
  gain?: number
  texture?: File
  hue?: number
}

interface Change extends Omit<LayerEdit, 'texture' | 'hue'> {
  texture?: Texture
}

export function layerControls(model: K2DModel, layer: Layer) {
  const arm = model.limbs.arms.find(arm => arm.layer === layer.name)
  const group = model.physics.find(group => group.layers.includes(layer.name))
  const mask = ['輪郭ベース', '白目R', '白目L'].includes(layer.name)
  const automatic = mask || layer.path.startsWith('表情差分') || layer.path === '頭/顔/輪郭/前髪影'
  return {
    automatic,
    tint: /^(?:瞳ベース|瞳孔)[RL]$/.test(layer.name),
    attach: !arm && !group && !automatic && !!model.limbs.arms.length
      && (layer.limbSide !== undefined || !!layer.dressHem),
    gain: arm?.poseGain ?? (group ? group.gain ?? 1.15 : undefined),
  }
}

async function editTexture(layer: Layer, input: Texture, hue: number) {
  const { bytes, mime } = input
  if (!matchesTexture(new DataView(bytes.buffer, bytes.byteOffset, bytes.length), { ...layer, mime }))
    throw new Error('K2D_INVALID_TEXTURE')
  const bitmap = await createImageBitmap(new Blob([bytes.slice()], { type: mime }))
  try {
    if (bitmap.width !== layer.w || bitmap.height !== layer.h)
      throw new Error('K2D_TEXTURE_DIMENSIONS')
    if (!hue)
      return input
    const canvas = new OffscreenCanvas(layer.w, layer.h)
    const ctx = canvas.getContext('2d')
    if (!ctx)
      throw new Error('K2D_TEXTURE_DECODE')
    ctx.filter = `hue-rotate(${hue}deg)`
    ctx.drawImage(bitmap, 0, 0)
    const png = await canvas.convertToBlob()
    return { bytes: new Uint8Array(await png.arrayBuffer()), mime: 'image/png' as const }
  }
  finally {
    bitmap.close()
  }
}

/** Retain opaque metadata for export only. The renderer receives the validated projection. */
export class K2DDraft {
  private readonly source: ReturnType<typeof parseK2DBundle>
  private readonly header: string
  private readonly history: Map<number, Change>[] = [new Map()]
  private current: K2DModel

  constructor(bytes: Uint8Array) {
    this.source = parseK2DBundle(bytes)
    this.header = new TextDecoder().decode(bytes.subarray(8, bytes.length - this.source.payload.length))
    this.current = this.source.model
    compileBindings(this.current)
  }

  get model() {
    return this.current
  }

  get dirty() {
    return this.history.length > 1
  }

  private texture(index: number, changes: Map<number, Change>): Texture {
    const { off, len, mime } = this.source.model.layers[index]
    return changes.get(index)?.texture ?? { bytes: this.source.payload.subarray(off, off + len), mime }
  }

  private pack(changes: Map<number, Change>) {
    // The parser validated this header. Keep unknown fields out of the runtime object.
    const raw = JSON.parse(this.header) as K2DModel
    let offset = 0
    for (const [index, layer] of raw.layers.entries()) {
      const change = changes.get(index)
      if (change) {
        if (change.opacity !== undefined)
          layer.opacity = change.opacity
        if (change.hidden !== undefined)
          layer.hidden = change.hidden
        if (change.binding === 'hem') {
          layer.dressHem = true
          layer.path = '下装'
          delete layer.limbSide
        }
        else if (change.binding !== undefined) {
          layer.limbSide = change.binding
          layer.path = '上半身/腕'
          delete layer.dressHem
        }
        if (change.gain !== undefined) {
          const arm = raw.limbs.arms.find(arm => arm.layer === layer.name)
          const group = raw.physics.find(group => group.layers.includes(layer.name))
          if (arm)
            arm.poseGain = change.gain
          else if (group)
            group.gain = change.gain
        }
      }
      const { bytes, mime } = this.texture(index, changes)
      layer.off = offset
      layer.len = bytes.length
      layer.mime = mime
      offset += bytes.length
    }
    const json = new TextEncoder().encode(JSON.stringify(raw))
    if (8 + json.length + offset > maxFileBytes)
      throw new RangeError('K2D_FILE_LIMIT')
    const output = new Uint8Array(8 + json.length + offset)
    output.set([0x4B, 0x32, 0x44, 0x31])
    new DataView(output.buffer).setUint32(4, json.length, true)
    output.set(json, 8)
    for (const [index, layer] of raw.layers.entries())
      output.set(this.texture(index, changes).bytes, 8 + json.length + layer.off)
    const { model } = parseK2DBundle(output)
    compileBindings(model)
    this.current = model
    return new File([output], 'edited.k2d', { type: 'application/octet-stream' })
  }

  async apply(index: number, edit: LayerEdit) {
    const layer = this.current.layers[index]
    if (!layer)
      throw new RangeError('K2D_UNKNOWN_LAYER')
    const controls = layerControls(this.current, layer)
    const { texture, hue = 0, ...patch } = edit
    if ((patch.binding !== undefined && !controls.attach)
      || (patch.gain !== undefined && (controls.gain === undefined || patch.gain < 0 || patch.gain > 8))
      || (controls.automatic && (patch.hidden !== undefined || patch.opacity !== undefined))
      || !Number.isFinite(hue) || (hue && !controls.tint)) {
      throw new Error('K2D_UNSUPPORTED_EDIT')
    }
    const previous = this.history.at(-1)
    const changes = new Map(previous)
    const change: Change = { ...changes.get(index), ...patch }
    if (texture || hue) {
      if (texture && (texture.size > maxFileBytes || !['image/png', 'image/webp'].includes(texture.type)))
        throw new Error('K2D_INVALID_TEXTURE')
      const input: Texture = texture
        ? { bytes: new Uint8Array(await texture.arrayBuffer()), mime: texture.type === 'image/png' ? 'image/png' : 'image/webp' }
        : this.texture(index, changes)
      change.texture = await editTexture(layer, input, hue)
    }
    if (previous !== this.history.at(-1))
      throw new Error('K2D_STALE_EDIT')
    if (patch.gain !== undefined) {
      const group = this.current.physics.find(group => group.layers.includes(layer.name))
      if (group) {
        for (const [other, existing] of changes) {
          if (other !== index && group.layers.includes(this.current.layers[other].name))
            changes.set(other, { ...existing, gain: undefined })
        }
      }
    }
    changes.set(index, change)
    const file = this.pack(changes)
    this.history.push(changes)
    this.trimHistory()
    return file
  }

  // Bound undo memory even if every operation replaces a large texture.
  private trimHistory() {
    const seen = new Set<Uint8Array>()
    let retained = 0
    for (let index = this.history.length - 1; index > 0; index--) {
      for (const { texture } of this.history[index].values()) {
        if (texture && !seen.has(texture.bytes)) {
          retained += texture.bytes.length
          seen.add(texture.bytes)
        }
      }
      if (retained > maxFileBytes || this.history.length - index > 12) {
        this.history.splice(1, index)
        break
      }
    }
  }

  undo() {
    if (this.dirty)
      this.history.pop()
    const previous = this.history.at(-1)
    if (previous?.size)
      return this.pack(previous)
    this.current = this.source.model
  }
}
