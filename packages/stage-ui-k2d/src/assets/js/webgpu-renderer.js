// Copyright (c) 2026 live2d-skill contributors. MIT license, see LICENSE.txt.
import { countResource, resources as counts } from '../../runtime/resources';

const SHADER_WGSL = `
struct Uniforms {
  view: vec4f,
  sel1: vec4f,
  sel2: vec4f,
  tintAlpha: vec4f,
  params: vec4f,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var uSampler: sampler;
@group(0) @binding(2) var uMaskTex: texture_2d<f32>;
@group(1) @binding(0) var uTex: texture_2d<f32>;

struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) scr: vec2f,
};

@vertex
fn vs_main(@location(0) aPos: vec2f, @location(1) aUV: vec2f) -> VSOut {
  let p = vec2f((aPos.x - u.view.x) * u.view.z, -(aPos.y - u.view.y) * u.view.w);
  var out: VSOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = aUV;
  out.scr = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4f {
  var c = textureSample(uTex, uSampler, in.uv);
  let mode = u.params.x;
  let alpha = u.tintAlpha.a;
  // Visible fringe meshes are unioned into the spare mask channel each frame.
  // Filter once on the face, in model-space units, independent of device pixel ratio.
  if (mode > 3.5) {
    let uv = in.scr - u.sel1.xy;
    let stride = u.sel1.zw;
    var shadow = 0.0;
    for (var y = -2; y <= 2; y++) {
      let wy = select(select(1.0,4.0,abs(y)==1),6.0,y==0);
      for (var x = -2; x <= 2; x++) {
        let wx = select(select(1.0,4.0,abs(x)==1),6.0,x==0);
        let coord = uv + vec2f(f32(x), f32(y)) * stride;
        shadow += wx * wy * textureSampleLevel(uMaskTex, uSampler, coord, 0.0).a;
      }
    }
    let shade = (shadow / 256.0) * alpha * c.a;
    return vec4f(u.tintAlpha.rgb * shade, shade);
  }
  if (mode > 2.5) {
    let uvS = clamp(in.scr, vec2f(0.0), vec2f(1.0));
    let jawBand = smoothstep(u.sel1.z, u.sel1.w, uvS.y);
    let c0 = textureSampleLevel(uMaskTex, uSampler, uvS, 0.0).r;
    let dx = u.sel1.x;
    let dy = u.sel1.y;
    let d2 = 0.70710678;
    let m1 = max(
      max(textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(dx, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).r,
          textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(-dx, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).r),
      max(textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(0.0, dy), vec2f(0.0), vec2f(1.0)), 0.0).r,
          textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(0.0, -dy), vec2f(0.0), vec2f(1.0)), 0.0).r)
    );
    let m2 = max(
      max(textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(dx * d2, dy * d2), vec2f(0.0), vec2f(1.0)), 0.0).r,
          textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(-dx * d2, dy * d2), vec2f(0.0), vec2f(1.0)), 0.0).r),
      max(textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(dx * d2, -dy * d2), vec2f(0.0), vec2f(1.0)), 0.0).r,
          textureSampleLevel(uMaskTex, uSampler, clamp(uvS + vec2f(-dx * d2, -dy * d2), vec2f(0.0), vec2f(1.0)), 0.0).r)
    );
    let mMax = max(m1, m2);
    let ring = smoothstep(0.08, 0.72, mMax) * (1.0 - smoothstep(0.32, 0.90, c0));
    let a = ring * jawBand * alpha;
    return vec4f(u.tintAlpha.rgb * a, a);
  }
  c = vec4f(c.rgb * u.tintAlpha.rgb, c.a);
  if (mode > 1.5) {
    let a = c.a * alpha;
    return vec4f(a, a, a, a);
  }
  var f = 1.0;
  let s1 = dot(u.sel1, vec4f(1.0));
  let s2 = dot(u.sel2, vec4f(1.0));
  let invFace = u.params.y;
  if (s1 > 0.5 || s2 > 0.5 || invFace > 0.5) {
    let m = textureSample(uMaskTex, uSampler, clamp(in.scr, vec2f(0.0), vec2f(1.0)));
    if (s1 > 0.5) { f *= dot(m, u.sel1); }
    if (s2 > 0.5) { f *= dot(m, u.sel2); }
    if (invFace > 0.5) { f *= (1.0 - m.r); }
  }
  c *= alpha * f;
  if (mode > 0.5) {
    return vec4f(vec3f(1.0 - c.a) + c.rgb, 1.0);
  }
  return c;
}
`;

const MIP_WGSL = `
@group(0) @binding(0) var mipSampler: sampler;
@group(0) @binding(1) var mipTex: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_mip(@builtin(vertex_index) vi: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var u = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  var o: VOut;
  o.pos = vec4f(p[vi], 0.0, 1.0);
  o.uv = u[vi];
  return o;
}

@fragment
fn fs_mip(in: VOut) -> @location(0) vec4f {
  return textureSample(mipTex, mipSampler, in.uv);
}
`;

const UNIFORM_STRIDE = 256;
const MAX_DRAWS_PER_FRAME = 4096;
const DYN_VB_BYTES = 16 * 1024 * 1024;
const ONE_TINT = [1, 1, 1];
const NONE_MASK = [0, 0, 0, 0];

let sharedGPU = null;

async function requestGPU() {
  if (!navigator.gpu) throw new Error('WebGPU is required');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter available');
  const device = await adapter.requestDevice();
  if (import.meta.env.DEV) counts.devices++;
  const listeners = new Set();
  device.lost.then(() => {
    if (import.meta.env.DEV) counts.devices--;
    sharedGPU = null;
    for (const listener of listeners) queueMicrotask(listener);
    listeners.clear();
  });
  return { adapter, device, adapterInfo: adapter.info, listeners };
}

export async function createWebGPURenderer(canvas, signal, onLost) {
  sharedGPU ??= requestGPU().catch(error => {
    sharedGPU = null;
    throw error;
  });
  const { adapter, device, adapterInfo, listeners } = await sharedGPU;
  signal?.throwIfAborted();
  const ctx = canvas.getContext('webgpu');
  if (!ctx) throw new Error('WebGPU canvas context unavailable');
  const swapFormat = navigator.gpu.getPreferredCanvasFormat();
  const resources = new Set();
  function track(resource) {
    if (import.meta.env.DEV) countResource(resource, 1);
    resources.add(resource);
    return resource;
  }
  function release(resource) {
    if (import.meta.env.DEV) countResource(resource, -1);
    resources.delete(resource);
    resource.destroy();
  }
  function dispose() {
    listeners.delete(onLost);
    for (const resource of resources) release(resource);
    ctx.unconfigure();
  }
  try {
    ctx.configure({
      device, format: swapFormat, alphaMode: 'premultiplied',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    if (onLost) listeners.add(onLost);
    return buildRenderer(canvas, ctx, swapFormat, adapter, device, adapterInfo, track, release, dispose);
  } catch (error) {
    dispose();
    throw error;
  }
}

function buildRenderer(canvas, ctx, swapFormat, adapter, device, adapterInfo, track, release, dispose) {
  let vertices = 0;
  const createBuffer = desc => track(device.createBuffer(desc));
  const createTexture = desc => track(device.createTexture(desc));

  const shaderMod = device.createShaderModule({ code: SHADER_WGSL });
  const mipMod = device.createShaderModule({ code: MIP_WGSL });

  const group0Layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const group1Layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [group0Layout, group1Layout] });

  const vertexBuffers = [
    { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] },
    { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] },
  ];

  const makePipeline = (format, blend, writeMask = GPUColorWrite.ALL) =>
    device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderMod, entryPoint: 'vs_main', buffers: vertexBuffers },
      fragment: {
        module: shaderMod,
        entryPoint: 'fs_main',
        targets: [{ format, blend, writeMask }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });

  const premulBlend = {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  };
  const multiplyBlend = {
    color: { operation: 'add', srcFactor: 'dst', dstFactor: 'zero' },
    alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
  };
  const addBlend = {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  };
  const maxBlend = {
    color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
    alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
  };

  const pipelines = {
    normal: makePipeline(swapFormat, premulBlend),
    multiply: makePipeline(swapFormat, multiplyBlend),
    layerAdd: makePipeline('rgba8unorm', addBlend),
    maskR: makePipeline('rgba8unorm', maxBlend, GPUColorWrite.RED),
    maskG: makePipeline('rgba8unorm', maxBlend, GPUColorWrite.GREEN),
    maskB: makePipeline('rgba8unorm', maxBlend, GPUColorWrite.BLUE),
    maskA: makePipeline('rgba8unorm', maxBlend, GPUColorWrite.ALPHA),
  };

  const mipLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });
  const mipPipeline = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
    vertex: { module: mipMod, entryPoint: 'vs_mip' },
    fragment: { module: mipMod, entryPoint: 'fs_mip', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });

  const linearSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const mipSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  let positionBytes = 0;
  let uniformBuf, uniformStage, dynVB, dynVBStage, dummyMaskBG0;

  const dummyMaskTex = createTexture({
    size: [2, 2],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: dummyMaskTex },
    new Uint8Array(16),
    { bytesPerRow: 8 },
    [2, 2],
  );
  // The engine builds all meshes before the first frame. Mask and color passes reuse each position upload.
  function reserveFrame(draws) {
    if (draws > MAX_DRAWS_PER_FRAME || positionBytes > DYN_VB_BYTES) throw new RangeError('K2D_FRAME_LIMIT');
    uniformBuf = createBuffer({
      size: UNIFORM_STRIDE * draws,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    uniformStage = new Float32Array(uniformBuf.size / 4);
    dynVB = createBuffer({
      size: positionBytes,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    dynVBStage = new Float32Array(positionBytes / 4);
    dummyMaskBG0 = device.createBindGroup({
      layout: group0Layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf, offset: 0, size: 80 } },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: dummyMaskTex.createView() },
      ],
    });
  }

  let rtW = 2, rtH = 2;
  let maskTex = null, maskView = null, maskBG0 = null;
  let layerTex = null, layerView = null, layerTexBind = null;

  function makeTexBind(tex) {
    return {
      tex,
      bg: device.createBindGroup({
        layout: group1Layout,
        entries: [{ binding: 0, resource: tex.createView() }],
      }),
    };
  }

  function resizeTargets(w, h) {
    w = Math.max(2, w | 0);
    h = Math.max(2, h | 0);
    if (maskTex && rtW === w && rtH === h) return;
    rtW = w;
    rtH = h;
    if (maskTex) release(maskTex);
    if (layerTex) {
      release(layerTex);
      layerTex = layerView = layerTexBind = null;
    }
    maskTex = createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    maskView = maskTex.createView();
    maskBG0 = device.createBindGroup({
      layout: group0Layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf, offset: 0, size: 80 } },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: maskView },
      ],
    });
  }

  function ensureLayerTarget() {
    if (layerTex) return;
    layerTex = createTexture({
      size: [rtW, rtH],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    layerView = layerTex.createView();
    layerTexBind = makeTexBind(layerTex);
  }

  function generateMipmaps(tex, mipCount) {
    if (mipCount <= 1) return;
    const enc = device.createCommandEncoder();
    for (let i = 1; i < mipCount; i++) {
      const bg = device.createBindGroup({
        layout: mipLayout,
        entries: [
          { binding: 0, resource: mipSampler },
          { binding: 1, resource: tex.createView({ baseMipLevel: i - 1, mipLevelCount: 1 }) },
        ],
      });
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: tex.createView({ baseMipLevel: i, mipLevelCount: 1 }),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
      });
      pass.setPipeline(mipPipeline);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([enc.finish()]);
  }

  function makeTexture(source, mipmap = true) {
    const w = Math.max(1, source.naturalWidth || source.width || 2);
    const h = Math.max(1, source.naturalHeight || source.height || 2);
    const mipLevelCount = mipmap ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    const tex = createTexture({
      size: [w, h],
      mipLevelCount,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
      { source },
      { texture: tex, premultipliedAlpha: true },
      [w, h],
    );
    if (mipLevelCount > 1) generateMipmaps(tex, mipLevelCount);
    const bind = makeTexBind(tex);
    bind.w = w;
    bind.h = h;
    bind.mipLevelCount = mipLevelCount;
    return bind;
  }

  function updateTexture(texObj, source) {
    const w = source.width || texObj.w;
    const h = source.height || texObj.h;
    device.queue.copyExternalImageToTexture(
      { source },
      { texture: texObj.tex, premultipliedAlpha: true },
      [w, h],
    );
    if (texObj.mipLevelCount > 1) generateMipmaps(texObj.tex, texObj.mipLevelCount);
  }

  function makeStaticBuffer(typed, usage) {
    const byteLen = Math.max(4, Math.ceil(typed.byteLength / 4) * 4);
    const buf = createBuffer({ size: byteLen, usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, typed);
    return buf;
  }

  function makeMesh(pos, uv, idx) {
    positionBytes += pos.byteLength;
    const posBuf = makeStaticBuffer(pos, GPUBufferUsage.VERTEX);
    const uvBuf = makeStaticBuffer(uv, GPUBufferUsage.VERTEX);
    const idxBuf = makeStaticBuffer(idx, GPUBufferUsage.INDEX);
    return {
      pos,
      uv,
      idx,
      posBuf,
      uvBuf,
      idxBuf,
      count: idx.length,
      nv: pos.length >> 1,
      dynOffset: -1,
      dynFrame: -1,
    };
  }

  function gridMesh(L, cell, maxDiv = 0) {
    const effCell = maxDiv > 0 ? Math.max(cell, Math.ceil(Math.max(L.w, L.h) / maxDiv)) : cell;
    const nx = Math.max(2, Math.ceil(L.w / effCell));
    const ny = Math.max(2, Math.ceil(L.h / effCell));
    const n = (nx + 1) * (ny + 1);
    vertices += n;
    if (!Number.isSafeInteger(n) || n > 65535 || vertices > 2000000) throw new RangeError('K2D_MESH_LIMIT');
    const rest = new Float32Array(n * 2);
    const uv = new Float32Array(n * 2);
    const idx = [];
    for (let j = 0, k = 0; j <= ny; j++) {
      for (let i = 0; i <= nx; i++, k++) {
        rest[k * 2] = L.x + (L.w * i) / nx;
        rest[k * 2 + 1] = L.y + (L.h * j) / ny;
        uv[k * 2] = i / nx;
        uv[k * 2 + 1] = j / ny;
        if (i < nx && j < ny) idx.push(k, k + 1, k + nx + 1, k + 1, k + nx + 2, k + nx + 1);
      }
    }
    const m = makeMesh(new Float32Array(n * 2), uv, new Uint16Array(idx));
    m.rest = rest;
    m.n = n;
    return m;
  }

  function stripMesh(maxVerts) {
    const m = makeMesh(new Float32Array(maxVerts * 2), new Float32Array(maxVerts * 2), new Uint16Array(maxVerts * 3));
    m.count = 0;
    return m;
  }

  const whiteCanvas = document.createElement('canvas');
  whiteCanvas.width = 2;
  whiteCanvas.height = 2;
  const wctx = whiteCanvas.getContext('2d');
  wctx.fillStyle = '#ffffff';
  wctx.fillRect(0, 0, 2, 2);
  const WHITE = makeTexture(whiteCanvas, false);

  const glossCanvas = document.createElement('canvas');
  glossCanvas.width = 64;
  glossCanvas.height = 64;
  const gctx = glossCanvas.getContext('2d');
  const ggrad = gctx.createRadialGradient(32, 32, 3, 32, 32, 28);
  ggrad.addColorStop(0, 'rgba(255,255,255,1)');
  ggrad.addColorStop(0.68, 'rgba(255,255,255,0.95)');
  ggrad.addColorStop(1, 'rgba(255,255,255,0)');
  gctx.fillStyle = ggrad;
  gctx.fillRect(0, 0, 64, 64);
  const GLOSS_TEX = makeTexture(glossCanvas, false);

  // Fullscreen NDC quad: vertex shader negates y so aPos.y=-1 maps to NDC y=+1 (top, uv.y=0).
  const fsQuad = makeMesh(
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    new Uint16Array([0, 1, 2, 1, 3, 2]),
  );
  const outlineQuad = makeMesh(
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    new Uint16Array([0, 1, 2, 1, 3, 2]),
  );

  let frameSeq = 0;
  let drawCount = 0;
  let dynFloatOffset = 0;
  let currentView = [0, 0, 1, 1];
  let encoder = null;
  let swapView = null;
  let mainPass = null;
  let mainCleared = false;
  let activePass = null;
  let activePipe = null;
  let activeBG0 = null;
  let inLayerPass = false;
  let pendingStaticUploads = [];

  function allocUniform(view4, sel1, sel2, tint, alpha, mode, invFace = 0) {
    if (drawCount * UNIFORM_STRIDE >= uniformStage.byteLength) throw new RangeError('K2D_FRAME_LIMIT');
    const off = drawCount * (UNIFORM_STRIDE / 4);
    const s = uniformStage;
    s[off] = view4[0]; s[off + 1] = view4[1]; s[off + 2] = view4[2]; s[off + 3] = view4[3];
    s[off + 4] = sel1[0]; s[off + 5] = sel1[1]; s[off + 6] = sel1[2]; s[off + 7] = sel1[3];
    s[off + 8] = sel2[0]; s[off + 9] = sel2[1]; s[off + 10] = sel2[2]; s[off + 11] = sel2[3];
    s[off + 12] = tint[0]; s[off + 13] = tint[1]; s[off + 14] = tint[2]; s[off + 15] = alpha;
    s[off + 16] = mode; s[off + 17] = invFace; s[off + 18] = 0; s[off + 19] = 0;
    const byteOff = drawCount * UNIFORM_STRIDE;
    drawCount++;
    return byteOff;
  }

  function stagePos(mesh, countFloats) {
    const n = countFloats || mesh.pos.length;
    if (dynFloatOffset + n > dynVBStage.length) throw new RangeError('K2D_FRAME_LIMIT');
    const byteOff = dynFloatOffset * 4;
    dynVBStage.set(n === mesh.pos.length ? mesh.pos : mesh.pos.subarray(0, n), dynFloatOffset);
    dynFloatOffset += n;
    mesh.dynOffset = byteOff;
    mesh.dynFrame = frameSeq;
    return byteOff;
  }

  function uploadPos(mesh) {
    stagePos(mesh, mesh.pos.length);
  }

  function uploadAll(mesh, nv, ni) {
    mesh.nv = nv;
    mesh.count = ni;
    stagePos(mesh, nv * 2);
    pendingStaticUploads.push({ buf: mesh.uvBuf, data: mesh.uv.slice(0, nv * 2) });
    pendingStaticUploads.push({ buf: mesh.idxBuf, data: mesh.idx.slice(0, ni) });
  }

  function beginFrame(view4) {
    resizeTargets(canvas.width, canvas.height);
    frameSeq++;
    drawCount = 0;
    dynFloatOffset = 0;
    pendingStaticUploads = [];
    currentView = view4;
    encoder = device.createCommandEncoder();
    swapView = ctx.getCurrentTexture().createView();
    mainPass = null;
    mainCleared = false;
    activePass = null;
    activePipe = null;
    activeBG0 = null;
    inLayerPass = false;
  }

  function beginMaskPass() {
    if (mainPass) { mainPass.end(); mainPass = null; }
    activePass = encoder.beginRenderPass({
      colorAttachments: [{
        view: maskView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    activePipe = null;
    activeBG0 = dummyMaskBG0;
  }

  function drawMask(channel, mesh, tex, alpha) {
    if (!mesh || mesh.count <= 0 || alpha <= 0.003) return;
    const pipe = channel === 0 ? pipelines.maskR : channel === 1 ? pipelines.maskG : channel === 2 ? pipelines.maskB : pipelines.maskA;
    const uOff = allocUniform(currentView, NONE_MASK, NONE_MASK, ONE_TINT, alpha, 2);
    if (uOff < 0) return;
    if (activePipe !== pipe) { activePass.setPipeline(pipe); activePipe = pipe; }
    activePass.setBindGroup(0, dummyMaskBG0, [uOff]);
    activePass.setBindGroup(1, tex.bg);
    if (mesh.dynFrame === frameSeq && mesh.dynOffset >= 0) {
      activePass.setVertexBuffer(0, dynVB, mesh.dynOffset, mesh.nv * 8);
    } else {
      activePass.setVertexBuffer(0, mesh.posBuf);
    }
    activePass.setVertexBuffer(1, mesh.uvBuf);
    activePass.setIndexBuffer(mesh.idxBuf, 'uint16');
    activePass.drawIndexed(mesh.count);
  }

  function endMaskPass() {
    if (activePass) { activePass.end(); activePass = null; }
    activePipe = null;
  }

  function ensureMainPass() {
    if (mainPass) return;
    mainPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: swapView,
        loadOp: mainCleared ? 'load' : 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    mainCleared = true;
    activePass = mainPass;
    activePipe = null;
    activeBG0 = maskBG0;
  }

  function drawMesh(mesh, tex, alpha, opts = {}) {
    if (!mesh || mesh.count <= 0 || alpha <= 0.003) return;
    const sel1 = opts.sel1 || NONE_MASK;
    const sel2 = opts.sel2 || NONE_MASK;
    const tint = opts.tint || ONE_TINT;
    const multiply = !!opts.multiply;
    const view4 = opts.view || currentView;
    const mode = opts.fringeShadow ? 4 : (multiply ? 1 : 0);
    const pipe = inLayerPass ? pipelines.layerAdd : (multiply ? pipelines.multiply : pipelines.normal);
    if (!inLayerPass) ensureMainPass();
    const invFace = !inLayerPass && opts.excludeFace ? 1 : 0;
    const uOff = allocUniform(view4, inLayerPass ? NONE_MASK : sel1, inLayerPass ? NONE_MASK : sel2, tint, alpha, mode, invFace);
    if (uOff < 0) return;
    const bg0 = inLayerPass ? dummyMaskBG0 : maskBG0;
    if (activePipe !== pipe) { activePass.setPipeline(pipe); activePipe = pipe; }
    activePass.setBindGroup(0, bg0, [uOff]);
    activePass.setBindGroup(1, tex.bg);
    if (mesh.dynFrame === frameSeq && mesh.dynOffset >= 0) {
      activePass.setVertexBuffer(0, dynVB, mesh.dynOffset, mesh.nv * 8);
    } else {
      activePass.setVertexBuffer(0, mesh.posBuf);
    }
    activePass.setVertexBuffer(1, mesh.uvBuf);
    activePass.setIndexBuffer(mesh.idxBuf, 'uint16');
    activePass.drawIndexed(mesh.count);
  }

  function drawFaceOutline(inkRgb, alpha, strokePx, jawStartScrY, jawEndScrY, ndcBox = null) {
    if (alpha <= 0.004 || strokePx <= 0.1 || inLayerPass) return;
    ensureMainPass();
    const stepX = strokePx / Math.max(2, rtW);
    const stepY = strokePx / Math.max(2, rtH);
    const uOff = allocUniform([0, 0, 1, 1], [stepX, stepY, jawStartScrY, jawEndScrY], NONE_MASK, inkRgb || [0.22, 0.18, 0.17], alpha, 3, 0);
    if (uOff < 0) return;
    if (activePipe !== pipelines.normal) { activePass.setPipeline(pipelines.normal); activePipe = pipelines.normal; }
    activePass.setBindGroup(0, maskBG0, [uOff]);
    activePass.setBindGroup(1, WHITE.bg);
    if (ndcBox) {
      const p = outlineQuad.pos;
      p[0] = ndcBox[0]; p[1] = ndcBox[1];
      p[2] = ndcBox[2]; p[3] = ndcBox[1];
      p[4] = ndcBox[0]; p[5] = ndcBox[3];
      p[6] = ndcBox[2]; p[7] = ndcBox[3];
      const off = stagePos(outlineQuad, 8);
      if (off >= 0) {
        activePass.setVertexBuffer(0, dynVB, off, 32);
      } else {
        activePass.setVertexBuffer(0, fsQuad.posBuf);
      }
    } else {
      activePass.setVertexBuffer(0, fsQuad.posBuf);
    }
    activePass.setVertexBuffer(1, fsQuad.uvBuf);
    activePass.setIndexBuffer(fsQuad.idxBuf, 'uint16');
    activePass.drawIndexed(fsQuad.count);
  }

  function makeLayer(drawFn, sel1, sel2, alpha = 1) {
    if (alpha <= 0.003) return;
    ensureLayerTarget();
    if (mainPass) { mainPass.end(); mainPass = null; }
    activePass = encoder.beginRenderPass({
      colorAttachments: [{
        view: layerView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    inLayerPass = true;
    activePipe = null;
    drawFn();
    activePass.end();
    activePass = null;
    inLayerPass = false;
    activePipe = null;
    ensureMainPass();
    drawMesh(fsQuad, layerTexBind, alpha, { sel1, sel2, view: [0, 0, 1, 1] });
  }

  function endFrame() {
    if (!mainCleared) ensureMainPass();
    if (mainPass) { mainPass.end(); mainPass = null; }
    activePass = null;
    if (dynFloatOffset > 0) {
      device.queue.writeBuffer(dynVB, 0, dynVBStage, 0, dynFloatOffset);
    }
    for (const u of pendingStaticUploads) {
      device.queue.writeBuffer(u.buf, 0, u.data);
    }
    if (drawCount > 0) {
      device.queue.writeBuffer(uniformBuf, 0, uniformStage, 0, drawCount * (UNIFORM_STRIDE / 4));
    }
    device.queue.submit([encoder.finish()]);
    encoder = null;
    swapView = null;
  }

  return {
    adapter,
    adapterInfo,
    device,
    swapFormat,
    WHITE,
    GLOSS_TEX,
    makeTexture,
    updateTexture,
    makeMesh,
    gridMesh,
    stripMesh,
    uploadPos,
    uploadAll,
    stagePos,
    reserveFrame,
    beginFrame,
    beginMaskPass,
    drawMask,
    endMaskPass,
    drawMesh,
    drawFaceOutline,
    makeLayer,
    endFrame,
    context: ctx,
    resizeTargets,
    dispose,
  };
}
