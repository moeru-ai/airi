import * as v from 'valibot'

/** Limit File reads before allocating the input buffer. */
export const maxFileBytes = 64 * 1024 * 1024
const maxMetadataBytes = 2 * 1024 * 1024
const maxPixels = 32 * 1024 * 1024
const scalar = v.pipe(v.number(), v.finite(), v.minValue(-32768), v.maxValue(32768))
const dimension = v.pipe(scalar, v.integer(), v.minValue(1), v.maxValue(8192))
const offset = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(maxFileBytes))
const positive = v.pipe(scalar, v.minValue(0.001))
const point = v.tuple([scalar, scalar])
const side = v.picklist([-1, 1])
const name = v.pipe(v.string(), v.minLength(1), v.maxLength(256), v.check(key => !(key in Object.prototype)))
const controls = v.record(name, v.pipe(scalar, v.minValue(-128), v.maxValue(128)))
const samples = v.pipe(v.array(scalar), v.minLength(2), v.maxLength(8192))
const eye = v.pipe(v.object({
  xa: scalar,
  xb: scalar,
  y: scalar,
  h: positive,
  U: samples,
  L: samples,
  iris: point,
}), v.check(o => o.U.length === o.L.length && o.U.length === o.xb - o.xa + 1))
const mouth = v.pipe(v.object({ xa: scalar, xb: scalar, Y: samples }), v.check(o => o.Y.length === o.xb - o.xa + 1))

const layerSchema = v.object({
  id: offset,
  name,
  path: v.pipe(v.string(), v.maxLength(512)),
  x: scalar,
  y: scalar,
  w: dimension,
  h: dimension,
  opacity: v.pipe(scalar, v.minValue(0), v.maxValue(1)),
  blend: v.picklist(['normal', 'multiply']),
  clip: v.boolean(),
  hidden: v.boolean(),
  limbSide: v.optional(side),
  legUnderHem: v.optional(v.boolean()),
  dressHem: v.optional(v.boolean()),
  bustTarget: v.optional(v.boolean()),
  off: offset,
  len: offset,
  mime: v.picklist(['image/webp', 'image/png']),
})

const metadata = v.object({
  pipeline: v.literal('live2d-skill'),
  size: v.tuple([dimension, dimension]),
  yMax: positive,
  waistY: positive,
  head3dMode: v.literal('true3d'),
  cornealGloss: v.boolean(),
  cheekBulge: scalar,
  view: v.object({ cx: scalar, cy: scalar, half: positive, zoom: positive }),
  pitch: controls,
  noseSpec: controls,
  backShellZ: point,
  tune: controls,
  params: controls,
  eyeTune: controls,
  neck: v.object({ complete: v.boolean() }),
  browAmp: scalar,
  hairWrap: scalar,
  hairRigid: v.pipe(v.array(name), v.maxLength(256)),
  rigidPins: v.strictObject({}),
  physics: v.pipe(v.array(v.object({
    id: name,
    type: v.literal('cloth'),
    layers: v.pipe(v.array(name), v.maxLength(256)),
    pivot: point,
    attach: v.literal('body'),
    gain: v.optional(v.pipe(scalar, v.minValue(0), v.maxValue(8))),
  })), v.maxLength(64)),
  limbs: v.object({
    arms: v.pipe(v.array(v.object({
      side,
      layer: name,
      sh: point,
      el: point,
      tip: point,
      handAnchored: v.boolean(),
      poseGain: scalar,
    })), v.maxLength(2)),
    legs: v.object({ waistY: positive, hasLower: v.boolean() }),
  }),
  curves: v.object({
    face: v.object({
      cx: scalar,
      y0: scalar,
      R: v.pipe(samples, v.check(values => values.some(radius => radius > 0))),
    }),
    eyeR: eye,
    eyeL: eye,
    browR: point,
    browL: point,
    mouth,
  }),
  layers: v.pipe(v.array(layerSchema), v.minLength(1), v.maxLength(256)),
  fringeShade: v.optional(v.object({ strength: scalar, softness: scalar })),
  utoFitVersion: v.optional(v.literal(1)),
  keyEye: v.optional(v.never()),
  keyMouth: v.optional(v.never()),
  p2lMouth: v.optional(v.never()),
})

/** Validated fields used by the curve-based runtime. */
export type K2DModel = v.InferOutput<typeof metadata>
type Layer = K2DModel['layers'][number]

// Read dimensions before handing a compressed texture to the browser.
export function matchesTexture(data: DataView, layer: Layer) {
  if (data.byteLength < 30)
    return false
  const word = (i: number) => data.getUint32(i)
  const le = (i: number) => data.getUint32(i, true)
  if (layer.mime === 'image/png') {
    return word(0) === 0x89504E47 && word(4) === 0x0D0A1A0A
      && word(8) === 13 && word(12) === 0x49484452
      && word(16) === layer.w && word(20) === layer.h
  }
  if (word(0) !== 0x52494646 || word(8) !== 0x57454250 || le(4) + 8 !== data.byteLength)
    return false
  switch (word(12)) {
    case 0x5650384C: // VP8L
      return data.getUint8(20) === 0x2F && (le(21) & 0x3FFF) + 1 === layer.w
        && ((le(21) >>> 14) & 0x3FFF) + 1 === layer.h
    case 0x56503858: // VP8X
      return !(data.getUint8(20) & 2) && (le(24) & 0xFFFFFF) + 1 === layer.w
        && (le(26) >>> 8) + 1 === layer.h
    case 0x56503820: // VP8
      return (word(22) & 0xFFFFFF) === 0x9D012A && (le(26) & 0x3FFF) === layer.w
        && ((le(26) >>> 16) & 0x3FFF) === layer.h
    default:
      return false
  }
}

/** Validate a K2D1 container without decoding textures or accessing the network. */
export function parseK2DBundle(bytes: Uint8Array) {
  if (bytes.length > maxFileBytes)
    throw new RangeError('K2D_FILE_LIMIT')
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  if (bytes.length < 8 || header.getUint32(0) !== 0x4B324431)
    throw new Error('K2D_INVALID_HEADER')
  const start = 8 + header.getUint32(4, true)
  if (start > maxMetadataBytes + 8 || start >= bytes.length)
    throw new Error('K2D_METADATA_LENGTH')
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(8, start)))
  }
  catch {
    throw new Error('K2D_INVALID_JSON')
  }
  const result = v.safeParse(metadata, raw, { abortEarly: true })
  if (!result.success)
    throw new Error(`K2D_UNSUPPORTED_METADATA (${v.getDotPath(result.issues[0]) ?? 'root'})`)
  const model = result.output
  const names = new Set<string>()
  const ids = new Set<number>()
  let end = 0
  let pixels = 0
  for (const layer of [...model.layers].sort((a, b) => a.off - b.off)) {
    if (names.has(layer.name) || ids.has(layer.id))
      throw new Error('K2D_DUPLICATE_LAYER')
    names.add(layer.name)
    ids.add(layer.id)
    if (layer.off < end || start + layer.off + layer.len > bytes.length)
      throw new Error('K2D_TEXTURE_RANGE')
    end = layer.off + layer.len
    pixels += layer.w * layer.h
    if (pixels > maxPixels)
      throw new RangeError('K2D_TEXTURE_LIMIT')
    if (!matchesTexture(new DataView(bytes.buffer, bytes.byteOffset + start + layer.off, layer.len), layer))
      throw new Error('K2D_INVALID_TEXTURE')
  }
  return { model, payload: bytes.subarray(start) }
}
