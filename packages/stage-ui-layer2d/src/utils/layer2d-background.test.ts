import type { Layer2DBackgroundGl } from './layer2d-background'

import { describe, expect, it, vi } from 'vitest'

import { computeCoverUvRect, createLayer2DBackgroundCompositor } from './layer2d-background'

function createMockGl() {
  const calls: Array<{ name: string, args: unknown[] }> = []
  const record = (name: string) => vi.fn((...args: unknown[]) => {
    calls.push({ name, args })
  })

  const gl: Layer2DBackgroundGl = {
    VERTEX_SHADER: 0x8B31,
    FRAGMENT_SHADER: 0x8B30,
    COMPILE_STATUS: 0x8B81,
    LINK_STATUS: 0x8B82,
    TEXTURE0: 0x84C0,
    TEXTURE_2D: 0x0DE1,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812F,
    FRAMEBUFFER: 0x8D40,
    DEPTH_TEST: 0x0B71,
    CULL_FACE: 0x0B44,
    BLEND: 0x0BE2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE_MINUS_DST_ALPHA: 0x0305,
    TRIANGLES: 0x0004,
    drawingBufferWidth: 1600,
    drawingBufferHeight: 900,
    createShader: vi.fn(() => ({}) as WebGLShader),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({}) as WebGLProgram),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    deleteProgram: vi.fn(),
    createVertexArray: vi.fn(() => ({}) as WebGLVertexArrayObject),
    deleteVertexArray: vi.fn(),
    getUniformLocation: vi.fn((_program, _name) => ({}) as WebGLUniformLocation),
    createTexture: vi.fn(() => ({}) as WebGLTexture),
    deleteTexture: vi.fn(),
    activeTexture: vi.fn(),
    bindTexture: vi.fn(),
    pixelStorei: record('pixelStorei'),
    texImage2D: vi.fn(),
    texParameteri: vi.fn(),
    bindFramebuffer: vi.fn(),
    viewport: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    blendFunc: record('blendFunc'),
    useProgram: vi.fn(),
    bindVertexArray: vi.fn(),
    uniform1i: vi.fn(),
    uniform4f: record('uniform4f'),
    drawArrays: record('drawArrays'),
  }

  return { gl, calls }
}

describe('computeCoverUvRect', () => {
  it('fills width and crops height when canvas is wider than image', () => {
    const [sx, sy, ox, oy] = computeCoverUvRect(1600, 900, 1000, 1000)
    expect(sx).toBe(1)
    expect(sy).toBeCloseTo(900 / 1600)
    expect(ox).toBe(0)
    expect(oy).toBeCloseTo((1 - 900 / 1600) / 2)
  })

  it('fills height and crops width when image is wider than canvas', () => {
    const [sx, sy, ox, oy] = computeCoverUvRect(600, 800, 1600, 800)
    expect(sx).toBeCloseTo(0.375)
    expect(sy).toBe(1)
    expect(ox).toBeCloseTo(0.3125)
    expect(oy).toBe(0)
  })

  it('returns identity rect for invalid dimensions', () => {
    expect(computeCoverUvRect(0, 900, 1000, 1000)).toEqual([1, 1, 0, 0])
  })
})

describe('createLayer2DBackgroundCompositor', () => {
  it('draws behind premultiplied pixels with destination-over blending and restores WebGL state', () => {
    const { gl, calls } = createMockGl()
    const compositor = createLayer2DBackgroundCompositor(gl)

    compositor.draw()
    expect(gl.drawArrays).not.toHaveBeenCalled()

    compositor.setImage({ naturalWidth: 1000, naturalHeight: 1000 } as HTMLImageElement)
    compositor.draw()

    expect(calls.filter(c => c.name === 'pixelStorei').map(c => c.args)).toEqual([
      [gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true],
      [gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    ])
    expect(calls.filter(c => c.name === 'blendFunc').map(c => c.args)).toEqual([
      [gl.ONE_MINUS_DST_ALPHA, gl.ONE],
      [gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
    ])
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.TRIANGLES, 0, 3)

    compositor.dispose()
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1)
    expect(gl.deleteVertexArray).toHaveBeenCalledTimes(1)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1)
  })
})
