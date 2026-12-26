export interface SpineModelBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface SpineViewportSize {
  width: number
  height: number
}

export interface SpineTransformInput {
  viewport: SpineViewportSize
  bounds?: SpineModelBounds
  scale: number
  position: { x: number, y: number }
}

export interface SpineSkeletonTransform {
  x: number
  y: number
  scaleX: number
  scaleY: number
}

const DEFAULT_FIT_MARGIN = 0.9

export function resolveSpineViewportSize(
  camera: { viewportWidth: number, viewportHeight: number } | undefined,
  canvas: { width: number, height: number } | undefined,
): SpineViewportSize | undefined {
  if (
    camera
    && Number.isFinite(camera.viewportWidth)
    && Number.isFinite(camera.viewportHeight)
    && camera.viewportWidth > 0
    && camera.viewportHeight > 0
  ) {
    return {
      width: camera.viewportWidth,
      height: camera.viewportHeight,
    }
  }

  if (
    canvas
    && Number.isFinite(canvas.width)
    && Number.isFinite(canvas.height)
    && canvas.width > 0
    && canvas.height > 0
  ) {
    return {
      width: canvas.width,
      height: canvas.height,
    }
  }

  return undefined
}

export function computeSpineSkeletonTransform(input: SpineTransformInput): SpineSkeletonTransform {
  // Auto-fit the model's intrinsic bounds into the viewport so tall or oversized
  // rigs stay visible by default. User scale multiplies on top, so 1 means fit.
  let baseScale = 1
  if (input.bounds && input.bounds.width > 0 && input.bounds.height > 0) {
    const fitScale = Math.min(
      input.viewport.width / input.bounds.width,
      input.viewport.height / input.bounds.height,
    ) * DEFAULT_FIT_MARGIN
    if (Number.isFinite(fitScale) && fitScale > 0)
      baseScale = fitScale
  }

  const finalScale = baseScale * input.scale

  if (input.bounds) {
    const centreX = input.bounds.x + input.bounds.width / 2
    const centreY = input.bounds.y + input.bounds.height / 2
    return {
      scaleX: finalScale,
      scaleY: finalScale,
      x: -finalScale * centreX + input.position.x,
      y: -finalScale * centreY + input.position.y,
    }
  }

  return {
    scaleX: finalScale,
    scaleY: finalScale,
    x: input.position.x,
    y: input.position.y,
  }
}

interface AppliedTransformSnapshot {
  viewportWidth: number
  viewportHeight: number
  boundsX: number | undefined
  boundsY: number | undefined
  boundsWidth: number | undefined
  boundsHeight: number | undefined
  scale: number
  positionX: number
  positionY: number
}

/**
 * Keeps a Spine skeleton transform synchronized with the active viewport and
 * store settings, skipping redundant recalculations when inputs are unchanged.
 */
export class SpineViewportTransformSync {
  private lastApplied: AppliedTransformSnapshot | undefined

  sync(
    skeleton: SpineSkeletonTransform,
    input: SpineTransformInput,
    onApplied?: () => void,
  ): boolean {
    if (
      !Number.isFinite(input.viewport.width) || input.viewport.width <= 0
      || !Number.isFinite(input.viewport.height) || input.viewport.height <= 0
    ) {
      return false
    }

    const prev = this.lastApplied
    if (
      prev
      && prev.viewportWidth === input.viewport.width
      && prev.viewportHeight === input.viewport.height
      && prev.boundsX === input.bounds?.x
      && prev.boundsY === input.bounds?.y
      && prev.boundsWidth === input.bounds?.width
      && prev.boundsHeight === input.bounds?.height
      && prev.scale === input.scale
      && prev.positionX === input.position.x
      && prev.positionY === input.position.y
    ) {
      return false
    }

    const next = computeSpineSkeletonTransform(input)
    skeleton.scaleX = next.scaleX
    skeleton.scaleY = next.scaleY
    skeleton.x = next.x
    skeleton.y = next.y

    this.lastApplied = {
      viewportWidth: input.viewport.width,
      viewportHeight: input.viewport.height,
      boundsX: input.bounds?.x,
      boundsY: input.bounds?.y,
      boundsWidth: input.bounds?.width,
      boundsHeight: input.bounds?.height,
      scale: input.scale,
      positionX: input.position.x,
      positionY: input.position.y,
    }

    onApplied?.()
    return true
  }

  reset(): void {
    this.lastApplied = undefined
  }
}
