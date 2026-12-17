import { describe, expect, it } from 'vitest'

import { compileBindings } from './bindings'
import { container, fixture } from './fixture'
import { parseK2DBundle } from './k2d-bundle'

describe('k2D1', () => {
  it('accepts a view into a larger buffer and strips untrusted fields', () => {
    const model = fixture()
    const bytes = container({ ...model, script: 'ignored', voices: ['ignored'] })
    const data = new Uint8Array(bytes.length + 4)
    data.set(bytes, 4)
    const result = parseK2DBundle(data.subarray(4))
    expect(result.model).toEqual(model)
    expect(result.payload.length).toBe(32)
  })

  it('rejects bad headers, lengths and invalid UTF-8', () => {
    const bytes = container(fixture())
    expect(() => parseK2DBundle(bytes.slice(1))).toThrow('K2D_INVALID_HEADER')
    expect(() => parseK2DBundle(bytes.slice(0, 8))).toThrow('K2D_METADATA_LENGTH')
    bytes[9] = 0xFF
    expect(() => parseK2DBundle(bytes)).toThrow('K2D_INVALID_JSON')
  })

  it('rejects missing samples and unsupported key shapes', () => {
    const model = fixture()
    expect(() => parseK2DBundle(container({ ...model, keyEye: {} }))).toThrow('keyEye')
    model.curves.mouth.Y.push(2)
    expect(() => parseK2DBundle(container(model))).toThrow('curves.mouth')
  })

  it('rejects truncated, overlapping and mismatched textures', () => {
    const model = fixture()
    expect(() => parseK2DBundle(container(model).slice(0, -1))).toThrow('K2D_TEXTURE_RANGE')
    model.layers.push({ ...model.layers[0], id: 8, name: 'second' })
    expect(() => parseK2DBundle(container(model))).toThrow('K2D_TEXTURE_RANGE')
    model.layers[0].w = 2
    expect(() => parseK2DBundle(container(model))).toThrow('K2D_INVALID_TEXTURE')
  })

  it('blocks reserved names and duplicate IDs', () => {
    const model = fixture()
    model.layers.push({ ...model.layers[0], name: 'constructor' })
    expect(() => parseK2DBundle(container(model))).toThrow('K2D_UNSUPPORTED_METADATA')
    model.layers[1].name = 'second'
    expect(() => parseK2DBundle(container(model))).toThrow('K2D_DUPLICATE_LAYER')
  })

  it('requires a target for an attachment and a fit marker for crop correction', () => {
    const model = fixture()
    model.layers[0].legUnderHem = true
    expect(compileBindings(model).crops.size).toBe(0)
    model.utoFitVersion = 1
    expect(compileBindings(model).crops.get('part')?.bottom).toBe(32)
    model.layers[0].limbSide = -1
    expect(() => compileBindings(model)).toThrow('K2D_INVALID_ARM')
  })

  it('only suppresses the static shadow if a visible caster exists', () => {
    const model = fixture()
    const layer = model.layers[0]
    model.layers = [
      { ...layer, id: 9, name: '前髪1', path: '頭/前髪' },
      { ...layer, id: 6, name: '輪郭ベース' },
      { ...layer, id: 3, name: '前髪1影', path: '頭/顔/輪郭/前髪影' },
    ]
    expect(compileBindings(model).suppressed.has('前髪1影')).toBe(true)
    model.layers[0].hidden = true
    expect(compileBindings(model).suppressed.size).toBe(0)
  })
})
