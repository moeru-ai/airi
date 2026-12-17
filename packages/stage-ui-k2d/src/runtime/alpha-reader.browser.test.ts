import { expect, it } from 'vitest'

import { alphaRegion, inspectAlpha } from './alpha-reader'

function withCanvas(check: (element: HTMLCanvasElement) => void) {
  const canvas = document.createElement('canvas')
  canvas.style.cssText = 'position:fixed;left:10px;top:12px;width:100px;height:50px'
  canvas.width = 200
  canvas.height = 75
  document.body.append(canvas)
  try {
    check(canvas)
  }
  finally {
    canvas.remove()
  }
}

it('maps the top-left CSS origin and clips a scaled radius to the canvas', () => {
  withCanvas((canvas) => {
    expect(alphaRegion(canvas, { x: 10, y: 12 }, 25)).toMatchObject({
      left: 0,
      top: 0,
      width: 51,
      height: 39,
      cx: 0,
      cy: 0,
      bytesPerRow: 256,
    })
    expect(alphaRegion(canvas, { x: 109.9, y: 61.9 }, 0)).toMatchObject({
      left: 199,
      top: 74,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    })
    expect(alphaRegion(canvas, { x: 110, y: 61 }, 0)).toBeUndefined()
    expect(alphaRegion(canvas, { x: 10, y: 62 }, 0)).toBeUndefined()
    expect(alphaRegion(canvas, { x: Number.NaN, y: 42 }, 0)).toBeUndefined()
    expect(alphaRegion(canvas, { x: 30, y: 42 }, 500)).toBeUndefined()
  })
})

it('excludes corners and row padding from the fade circle and scales alpha after composition', () => {
  withCanvas((canvas) => {
    const region = alphaRegion(canvas, { x: 60, y: 37 }, 10)!
    const { bytesPerRow, cx, cy } = region
    const data = new Uint8Array(bytesPerRow * region.height)
    data[3] = 255
    data[bytesPerRow - 1] = 255
    expect(inspectAlpha(data, region, 1)).toEqual({ exact: false, nearby: false })
    data[cy * bytesPerRow + (cx + 20) * 4 + 3] = 255
    expect(inspectAlpha(data, region, 1)).toEqual({ exact: false, nearby: true })
    data[cy * bytesPerRow + cx * 4 + 3] = 16
    expect(inspectAlpha(data, region, 0.5).exact).toBe(false)
    expect(inspectAlpha(data, region, 1).exact).toBe(true)
    expect(inspectAlpha(data, region, 0)).toEqual({ exact: false, nearby: false })
  })
})
