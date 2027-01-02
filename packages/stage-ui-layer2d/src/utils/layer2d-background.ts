const BACKGROUND_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const BACKGROUND_FS = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec4 uUvRect;
out vec4 oCol;
void main() {
  oCol = texture(uTex, vUv * uUvRect.xy + uUvRect.zw);
}
`

export type CoverUvRect = [scaleX: number, scaleY: number, offsetX: number, offsetY: number]

export function computeCoverUvRect(
  canvasWidth: number,
  canvasHeight: number,
  imageWidth: number,
  imageHeight: number,
): CoverUvRect {
  if (canvasWidth <= 0 || canvasHeight <= 0 || imageWidth <= 0 || imageHeight <= 0)
    return [1, 1, 0, 0]

  const canvasAspect = canvasWidth / canvasHeight
  const imageAspect = imageWidth / imageHeight

  if (canvasAspect > imageAspect) {
    const scaleY = imageAspect / canvasAspect
    return [1, scaleY, 0, (1 - scaleY) * 0.5]
  }

  const scaleX = canvasAspect / imageAspect
  return [scaleX, 1, (1 - scaleX) * 0.5, 0]
}

export interface Layer2DBackgroundCompositor {
  setImage: (image: HTMLImageElement | null) => void
  draw: () => void
  dispose: () => void
}

export type Layer2DBackgroundGl = Pick<
  WebGL2RenderingContext,
  | 'VERTEX_SHADER'
  | 'FRAGMENT_SHADER'
  | 'COMPILE_STATUS'
  | 'LINK_STATUS'
  | 'TEXTURE0'
  | 'TEXTURE_2D'
  | 'UNPACK_PREMULTIPLY_ALPHA_WEBGL'
  | 'RGBA'
  | 'UNSIGNED_BYTE'
  | 'TEXTURE_MIN_FILTER'
  | 'TEXTURE_MAG_FILTER'
  | 'TEXTURE_WRAP_S'
  | 'TEXTURE_WRAP_T'
  | 'LINEAR'
  | 'CLAMP_TO_EDGE'
  | 'FRAMEBUFFER'
  | 'DEPTH_TEST'
  | 'CULL_FACE'
  | 'BLEND'
  | 'ONE'
  | 'ONE_MINUS_SRC_ALPHA'
  | 'ONE_MINUS_DST_ALPHA'
  | 'TRIANGLES'
  | 'drawingBufferWidth'
  | 'drawingBufferHeight'
  | 'createShader'
  | 'shaderSource'
  | 'compileShader'
  | 'getShaderParameter'
  | 'deleteShader'
  | 'createProgram'
  | 'attachShader'
  | 'linkProgram'
  | 'getProgramParameter'
  | 'deleteProgram'
  | 'createVertexArray'
  | 'deleteVertexArray'
  | 'getUniformLocation'
  | 'createTexture'
  | 'deleteTexture'
  | 'activeTexture'
  | 'bindTexture'
  | 'pixelStorei'
  | 'texImage2D'
  | 'texParameteri'
  | 'bindFramebuffer'
  | 'viewport'
  | 'disable'
  | 'enable'
  | 'blendFunc'
  | 'useProgram'
  | 'bindVertexArray'
  | 'uniform1i'
  | 'uniform4f'
  | 'drawArrays'
>

function compileShader(gl: Layer2DBackgroundGl, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader)
    return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

/**
 * Composites a scene background behind an already-drawn premultiplied Layer2D frame
 * using destination-over blending so desktop alpha samplers see opaque background pixels.
 */
export function createLayer2DBackgroundCompositor(gl: Layer2DBackgroundGl): Layer2DBackgroundCompositor {
  const vs = compileShader(gl, gl.VERTEX_SHADER, BACKGROUND_VS)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, BACKGROUND_FS)
  const program = vs && fs ? gl.createProgram() : null
  let linked = false

  if (program && vs && fs) {
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    linked = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS))
  }
  if (vs)
    gl.deleteShader(vs)
  if (fs)
    gl.deleteShader(fs)

  if (!program || !linked) {
    if (program)
      gl.deleteProgram(program)
    return {
      setImage: () => {},
      draw: () => {},
      dispose: () => {},
    }
  }

  const vao = gl.createVertexArray()
  const uTex = gl.getUniformLocation(program, 'uTex')
  const uUvRect = gl.getUniformLocation(program, 'uUvRect')

  let texture: WebGLTexture | null = null
  let imageWidth = 0
  let imageHeight = 0
  let disposed = false

  function clearTexture() {
    if (texture) {
      gl.deleteTexture(texture)
      texture = null
    }
    imageWidth = 0
    imageHeight = 0
  }

  function setImage(image: HTMLImageElement | null) {
    if (disposed)
      return

    clearTexture()
    if (!image || image.naturalWidth <= 0 || image.naturalHeight <= 0)
      return

    const nextTexture = gl.createTexture()
    if (!nextTexture)
      return

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, nextTexture)
    // Layer2DEngine expects UNPACK_PREMULTIPLY_ALPHA_WEBGL to remain false between uploads.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    texture = nextTexture
    imageWidth = image.naturalWidth
    imageHeight = image.naturalHeight
  }

  function draw() {
    if (disposed || !texture || !vao)
      return

    const width = gl.drawingBufferWidth
    const height = gl.drawingBufferHeight
    if (width <= 0 || height <= 0)
      return

    const [sx, sy, ox, oy] = computeCoverUvRect(width, height, imageWidth, imageHeight)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE_MINUS_DST_ALPHA, gl.ONE)

    gl.useProgram(program)
    gl.bindVertexArray(vao)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.uniform1i(uTex, 0)
    gl.uniform4f(uUvRect, sx, sy, ox, oy)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.bindVertexArray(null)
  }

  function dispose() {
    if (disposed)
      return
    disposed = true
    clearTexture()
    if (vao)
      gl.deleteVertexArray(vao)
    gl.deleteProgram(program)
  }

  return {
    setImage,
    draw,
    dispose,
  }
}
