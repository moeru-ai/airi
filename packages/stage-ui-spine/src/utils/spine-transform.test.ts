import { describe, expect, it, vi } from 'vitest'

import * as spine from '@esotericsoftware/spine-webgl'

import { updateSpineWorldTransform } from './spine-runtime'
import { computeSpineSkeletonTransform, resolveSpineViewportSize, SpineViewportTransformSync } from './spine-transform'

function createTestSkeleton() {
  const data = new spine.SkeletonData()
  const root = new spine.BoneData(0, 'root', null)
  const tip = new spine.BoneData(1, 'tip', root)
  tip.y = 100
  data.bones.push(root, tip)
  return new spine.Skeleton(data)
}

describe('spine viewport transform sync', () => {
  // ROOT CAUSE:
  //
  // Model initialization applied the transform using the provisional 1x canvas
  // backing size before the first render invoked `renderer.resize(ResizeMode.Expand)`.
  // At 1.5x DPR, the backing buffer and camera viewport expanded by 1.5x while
  // skeleton scale stayed at the 1x value, shrinking the drawn model to 2/3 size.
  it('recomputes skeleton scale and world transforms after a first-render 1.5x DPR resize', () => {
    const sync = new SpineViewportTransformSync()
    const skeleton = createTestSkeleton()
    const bounds = { x: -50, y: 0, width: 100, height: 100 }
    const scale = 0.72
    const position = { x: 0, y: 0 }
    const updateWorldTransform = vi.fn(() => updateSpineWorldTransform(spine, skeleton))

    // Initial pass runs before `renderer.resize` with provisional CSS-sized backing store.
    const canvas = { width: 221, height: 160 }
    const initialViewport = resolveSpineViewportSize(undefined, canvas)!
    expect(sync.sync(skeleton, { viewport: initialViewport, bounds, scale, position }, updateWorldTransform)).toBe(true)

    const initialCssHeight = (bounds.height * skeleton.scaleY / initialViewport.height) * 160
    expect(initialCssHeight).toBeCloseTo(103.68, 2)
    expect(updateWorldTransform).toHaveBeenCalledTimes(1)

    // First render calls `renderer.resize(ResizeMode.Expand)` at 1.5x DPR.
    canvas.width = Math.round(221 * 1.5)
    canvas.height = Math.round(160 * 1.5)
    const camera = { viewportWidth: canvas.width, viewportHeight: canvas.height }
    const postResizeViewport = resolveSpineViewportSize(camera, canvas)!

    expect(sync.sync(skeleton, { viewport: postResizeViewport, bounds, scale, position }, updateWorldTransform)).toBe(true)
    expect(updateWorldTransform).toHaveBeenCalledTimes(2)

    const postResizeCssHeight = (bounds.height * skeleton.scaleY / postResizeViewport.height) * 160
    expect(postResizeCssHeight).toBeCloseTo(103.68, 2)
    expect(skeleton.bones[1].worldY - skeleton.bones[0].worldY).toBeCloseTo(100 * skeleton.scaleY, 5)
  })

  it('skips redundant recomputation when viewport and transform inputs are unchanged', () => {
    const sync = new SpineViewportTransformSync()
    const skeleton = createTestSkeleton()
    const bounds = { x: -50, y: 0, width: 100, height: 100 }
    const updateWorldTransform = vi.fn()

    const input = {
      viewport: { width: 332, height: 240 },
      bounds,
      scale: 0.72,
      position: { x: 10, y: -5 },
    }

    expect(sync.sync(skeleton, input, updateWorldTransform)).toBe(true)
    expect(sync.sync(skeleton, input, updateWorldTransform)).toBe(false)
    expect(sync.sync(skeleton, { ...input, viewport: { width: 332, height: 240 }, position: { x: 10, y: -5 } }, updateWorldTransform)).toBe(false)
    expect(updateWorldTransform).toHaveBeenCalledTimes(1)
  })

  it('tracks repeated viewport resizes and manual scale changes accurately', () => {
    const sync = new SpineViewportTransformSync()
    const skeleton = createTestSkeleton()
    const bounds = { x: 0, y: 0, width: 100, height: 200 }
    const updateWorldTransform = vi.fn()

    // Initial 1.5x DPR viewport.
    expect(sync.sync(skeleton, {
      viewport: { width: 300, height: 600 },
      bounds,
      scale: 1,
      position: { x: 0, y: 0 },
    }, updateWorldTransform)).toBe(true)
    expect(skeleton.scaleY).toBeCloseTo(2.7, 5)

    // Viewport resizes to a smaller height. Default auto-fit scales with viewport.
    expect(sync.sync(skeleton, {
      viewport: { width: 300, height: 400 },
      bounds,
      scale: 1,
      position: { x: 0, y: 0 },
    }, updateWorldTransform)).toBe(true)
    expect(skeleton.scaleY).toBeCloseTo(1.8, 5)

    // Manual user scale multiplier applies on top of the current viewport fit.
    expect(sync.sync(skeleton, {
      viewport: { width: 300, height: 400 },
      bounds,
      scale: 0.5,
      position: { x: 12, y: -8 },
    }, updateWorldTransform)).toBe(true)
    expect(skeleton.scaleY).toBeCloseTo(0.9, 5)
    expect(skeleton.x).toBeCloseTo(-0.9 * 50 + 12, 5)
    expect(skeleton.y).toBeCloseTo(-0.9 * 100 - 8, 5)
    expect(updateWorldTransform).toHaveBeenCalledTimes(3)
  })

  it('ignores non-positive viewports and recomputes after reset', () => {
    const sync = new SpineViewportTransformSync()
    const skeleton = createTestSkeleton()
    const updateWorldTransform = vi.fn()

    expect(sync.sync(skeleton, {
      viewport: { width: 0, height: 240 },
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      scale: 1,
      position: { x: 0, y: 0 },
    }, updateWorldTransform)).toBe(false)
    expect(updateWorldTransform).not.toHaveBeenCalled()

    const validInput = {
      viewport: { width: 200, height: 200 },
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      scale: 1,
      position: { x: 0, y: 0 },
    }
    expect(sync.sync(skeleton, validInput, updateWorldTransform)).toBe(true)
    sync.reset()
    expect(sync.sync(skeleton, validInput, updateWorldTransform)).toBe(true)
    expect(updateWorldTransform).toHaveBeenCalledTimes(2)
  })

  it('falls back to raw user scale and position when model bounds are absent', () => {
    const transform = computeSpineSkeletonTransform({
      viewport: { width: 400, height: 300 },
      bounds: undefined,
      scale: 1.25,
      position: { x: 15, y: -20 },
    })

    expect(transform).toEqual({
      scaleX: 1.25,
      scaleY: 1.25,
      x: 15,
      y: -20,
    })
  })
})
