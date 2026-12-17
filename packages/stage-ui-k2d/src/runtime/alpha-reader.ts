import type { Point } from '../driver/interaction'

import { countResource } from './resources'

declare const GPUBufferUsage: { readonly COPY_DST: GPUBufferUsageFlags, readonly MAP_READ: GPUBufferUsageFlags }
declare const GPUMapMode: { readonly READ: GPUMapModeFlags }

export interface AlphaHit {
  exact: boolean
  nearby: boolean
}

export interface AlphaSource {
  sampleAlpha: (point: Point, radius: number) => Promise<AlphaHit | undefined>
}

export type FrameProbe = (source: AlphaSource, nowMs: number, pressed: boolean) => void

/** WebGPU copies start at the top left. Each row starts on a 256-byte boundary. */
export function alphaRegion(canvas: HTMLCanvasElement, point: Point, radius: number) {
  const box = canvas.getBoundingClientRect()
  const dx = point.x - box.left
  const dy = point.y - box.top
  if (!(dx >= 0) || !(dy >= 0) || !(dx < box.width) || !(dy < box.height) || !(radius >= 0) || !(radius <= 25))
    return

  const scaleX = canvas.width / box.width
  const scaleY = canvas.height / box.height
  const x = Math.floor(dx * scaleX)
  const y = Math.floor(dy * scaleY)
  const rx = Math.ceil(radius * scaleX)
  const ry = Math.ceil(radius * scaleY)
  const left = Math.max(0, x - rx)
  const top = Math.max(0, y - ry)
  const width = Math.min(canvas.width, x + rx + 1) - left
  const height = Math.min(canvas.height, y + ry + 1) - top
  if (width < 1 || height < 1 || width > 256 || height > 256)
    return

  const bytesPerRow = height === 1 ? width * 4 : Math.ceil(width / 64) * 256
  return { left, top, width, height, bytesPerRow, cx: x - left, cy: y - top, scaleX, scaleY, radius }
}

type Region = NonNullable<ReturnType<typeof alphaRegion>>

export function inspectAlpha(data: Uint8Array, region: Region, opacity: number): AlphaHit {
  const { cx, cy, bytesPerRow, scaleX, scaleY, radius } = region
  const opaque = (x: number, y: number) => data[y * bytesPerRow + x * 4 + 3] * opacity > 8
  const exact = opaque(cx, cy)
  if (exact || !radius)
    return { exact, nearby: exact }

  for (let y = 0; y < region.height; y++) {
    const dy = (y - cy) / scaleY
    for (let x = 0; x < region.width; x++) {
      const dx = (x - cx) / scaleX
      if (dx * dx + dy * dy <= radius * radius && opaque(x, y))
        return { exact, nearby: true }
    }
  }
  return { exact, nearby: false }
}

/** Reuse one staging buffer. A press has its own reader so a hover cannot drop it. */
export class AlphaReader {
  private buffer?: GPUBuffer
  private busy = false

  constructor(private readonly device: GPUDevice, private readonly context: GPUCanvasContext) {}

  async read(region: Region, opacity: number) {
    if (this.busy)
      return
    const { left, top, width, height, bytesPerRow } = region
    const size = bytesPerRow * height
    if (!this.buffer || this.buffer.size < size) {
      this.dispose()
      this.buffer = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      if (import.meta.env.DEV)
        countResource(this.buffer, 1)
    }
    const buffer = this.buffer
    this.busy = true
    try {
      const copy = this.device.createCommandEncoder()
      copy.copyTextureToBuffer(
        { texture: this.context.getCurrentTexture(), origin: [left, top] },
        { buffer, bytesPerRow: height > 1 ? bytesPerRow : undefined },
        [width, height],
      )
      this.device.queue.submit([copy.finish()])
      await buffer.mapAsync(GPUMapMode.READ, 0, size)
      return inspectAlpha(new Uint8Array(buffer.getMappedRange(0, size)), region, opacity)
    }
    finally {
      if (buffer.mapState === 'mapped')
        buffer.unmap()
      this.busy = false
    }
  }

  dispose() {
    if (import.meta.env.DEV && this.buffer)
      countResource(this.buffer, -1)
    this.buffer?.destroy()
    this.buffer = undefined
  }
}
