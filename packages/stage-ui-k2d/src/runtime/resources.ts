/** Development counters cover explicit ownership in one renderer process. The shared device lives across model changes. */
export const resources = {
  devices: 0,
  textures: 0,
  buffers: 0,
  bufferBytes: 0,
  bitmaps: 0,
}

/** Include readback buffers alongside the buffers that hold mesh data. */
export function countResource(resource: GPUBuffer | GPUTexture, change: 1 | -1) {
  if ('size' in resource) {
    resources.buffers += change
    resources.bufferBytes += resource.size * change
  }
  else {
    resources.textures += change
  }
}
