import type { K2DModel } from './k2d-bundle'

/** Synthetic part and curves for container and texture tests. */
export function fixture(): K2DModel {
  const eye = { xa: 0, xb: 1, y: 1, h: 1, U: [0, 0], L: [1, 1], iris: [1, 1] as [number, number] }
  return {
    pipeline: 'live2d-skill',
    size: [32, 32],
    yMax: 32,
    waistY: 24,
    head3dMode: 'true3d',
    cornealGloss: false,
    cheekBulge: 0,
    view: { cx: 16, cy: 16, half: 16, zoom: 1 },
    pitch: {},
    noseSpec: {},
    backShellZ: [0, 0],
    tune: {},
    params: {},
    eyeTune: {},
    neck: { complete: true },
    browAmp: 0,
    hairWrap: 0,
    hairRigid: [],
    rigidPins: {},
    physics: [],
    limbs: { arms: [], legs: { waistY: 24, hasLower: false } },
    curves: {
      face: { cx: 16, y0: 0, R: [1, 2, 1] },
      eyeR: eye,
      eyeL: eye,
      browR: [1, 1],
      browL: [2, 1],
      mouth: { xa: 0, xb: 1, Y: [1, 1] },
    },
    layers: [{
      id: 7,
      name: 'part',
      path: '体',
      x: 15,
      y: 15,
      w: 1,
      h: 1,
      opacity: 1,
      blend: 'normal',
      clip: false,
      hidden: false,
      off: 0,
      len: 32,
      mime: 'image/png',
    }],
  }
}

/** A header with an optional texture. Parser tests only need the size record. */
export function container(model: unknown, payload?: Uint8Array) {
  const json = new TextEncoder().encode(JSON.stringify(model))
  const bytes = new Uint8Array(8 + json.length + (payload?.length ?? 32))
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x4B324431)
  view.setUint32(4, json.length, true)
  bytes.set(json, 8)
  if (payload) {
    bytes.set(payload, 8 + json.length)
    return bytes
  }
  const words = [0x89504E47, 0x0D0A1A0A, 13, 0x49484452, 1, 1]
  words.forEach((word, index) => view.setUint32(8 + json.length + index * 4, word))
  return bytes
}
