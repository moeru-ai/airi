import { expect, it } from 'vitest'

import { container, fixture } from './fixture'
import { parseK2DBundle } from './k2d-bundle'
import { K2DDraft } from './k2d-writer'

async function png(color: string, width = 1) {
  const canvas = new OffscreenCanvas(width, 1)
  const context = canvas.getContext('2d')!
  context.fillStyle = color
  context.fillRect(0, 0, width, 1)
  return new File([await canvas.convertToBlob()], 'texture.png', { type: 'image/png' })
}

async function sample() {
  const model = fixture()
  const data = new Uint8Array(await (await png('red')).arrayBuffer())
  const layer = { ...model.layers[0], len: data.length }
  model.layers = [{ ...layer, name: '瞳孔L', off: data.length }, { ...layer, id: 8 }]
  model.physics.push({ id: 'cloth', type: 'cloth', layers: ['part'], pivot: [0, 0], attach: 'body' })
  return { bytes: container({ ...model, custom: { untouched: true } }, new Uint8Array([...data, ...data])), data }
}

it('rebuilds offsets in layer order and preserves opaque metadata and untouched bytes', async () => {
  const { bytes, data } = await sample()
  const draft = new K2DDraft(bytes)
  await draft.apply(0, { texture: await png('blue'), opacity: 0.5 })
  const file = await draft.apply(1, { hidden: true, gain: 1.4 })
  const result = new Uint8Array(await file.arrayBuffer())
  const { model, payload } = parseK2DBundle(result)
  expect(model.layers[0]).toMatchObject({ off: 0, opacity: 0.5 })
  expect(model.layers[1]).toMatchObject({ off: model.layers[0].len, hidden: true })
  expect(model.physics[0].gain).toBe(1.4)
  expect(payload.slice(model.layers[1].off)).toEqual(data)
  expect(payload.slice(0, model.layers[0].len)).not.toEqual(data)
  expect(new TextDecoder().decode(result.subarray(8, result.length - payload.length))).toContain('"custom":{"untouched":true}')
  expect(draft.undo()).toBeInstanceOf(File)
  expect(draft.model.layers[1].hidden).toBe(false)
  expect(draft.undo()).toBeUndefined()
  expect(draft.dirty).toBe(false)
  expect(draft.model).toEqual(parseK2DBundle(bytes).model)
})

it('checks image dimensions and decoding before committing edits', async () => {
  const { bytes, data } = await sample()
  const draft = new K2DDraft(bytes)
  await expect(draft.apply(0, { texture: await png('red', 2) })).rejects.toThrow('K2D_INVALID_TEXTURE')
  const bad = new File([data.slice(0, 30)], 'broken.png', { type: 'image/png' })
  await expect(draft.apply(0, { texture: bad })).rejects.toThrow()
  await expect(draft.apply(0, { opacity: 3 })).rejects.toThrow()
  await expect(draft.apply(1, { binding: -1 })).rejects.toThrow()
  expect(draft.dirty).toBe(false)
  const file = await draft.apply(0, { hue: 120 })
  const { payload, model } = parseK2DBundle(new Uint8Array(await file.arrayBuffer()))
  expect(payload.slice(0, model.layers[0].len)).not.toEqual(data)
})

it('moves an attachment between its arm and the hem and rolls back an invalid binding', async () => {
  const model = fixture()
  const layer = model.layers[0]
  const data = new Uint8Array(await (await png('red')).arrayBuffer())
  model.layers = [
    { ...layer, len: data.length, name: 'arm', limbSide: -1 },
    { ...layer, len: data.length, name: 'bow', limbSide: -1, id: 9, off: data.length },
  ]
  model.limbs.arms.push({ side: -1, layer: 'arm', sh: [0, 0], el: [0, 8], tip: [0, 15], handAnchored: false, poseGain: 0.5 })
  const draft = new K2DDraft(container(model, new Uint8Array([...data, ...data])))
  await draft.apply(1, { binding: 'hem' })
  expect(draft.model.layers[1].dressHem).toBe(true)
  expect(draft.model.layers[1].limbSide).toBeUndefined()
  await expect(draft.apply(1, { binding: 1 })).rejects.toThrow('K2D_INVALID_ARM')
  expect(draft.model.layers[1].dressHem).toBe(true)
  await draft.apply(1, { binding: -1 })
  await draft.apply(0, { gain: 0.7 })
  expect(draft.model.layers[1].limbSide).toBe(-1)
  expect(draft.model.layers[1].dressHem).toBeUndefined()
  expect(draft.model.limbs.arms[0].poseGain).toBe(0.7)
})
