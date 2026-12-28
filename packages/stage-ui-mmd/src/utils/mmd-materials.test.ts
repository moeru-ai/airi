import type { MMDMaterialParameters } from '@moeru/three-mmd/materials'

import { MMD, PmxObject } from '@moeru/three-mmd'
import { MMDToonMaterial } from '@moeru/three-mmd/materials/toon'
import {
  BufferGeometry,
  Color,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshPhongMaterial,
  Skeleton,
  SkinnedMesh,
  Texture,
} from 'three'
import { describe, expect, it } from 'vitest'

import {
  applyMMDMaterialOpacity,
  collectMMDMaterials,
  disposeMMDObject,
  prepareMMDMaterials,
  restoreMMDMaterialOpacity,
  setMMDMaterialGlow,
} from './mmd-materials'

function createDescriptor(name: string, opacity = 1): MMDMaterialParameters {
  return {
    ambient: new Color(0.1, 0.2, 0.3),
    color: new Color(0.4, 0.5, 0.6),
    name,
    opacity,
    shininess: 16,
    specular: new Color(0.2, 0.3, 0.4),
    toonMap: new Texture(),
    transparent: opacity < 1,
  }
}

/** Builds a one-material model with a morph that multiplies the material opacity by 0.5. */
function createFadeMorphModel(surface: MMDToonMaterial): MMD {
  const mesh = new SkinnedMesh(new BufferGeometry(), [surface])
  mesh.bind(new Skeleton())

  return new MMD({
    bones: [],
    displayFrames: [],
    header: {
      additionalVec4Count: 0,
      boneIndexSize: 4,
      comment: '',
      encoding: PmxObject.Header.Encoding.Utf8,
      englishComment: '',
      englishModelName: '',
      materialIndexSize: 4,
      modelName: '',
      morphIndexSize: 4,
      rigidBodyIndexSize: 4,
      signature: 'PMX',
      textureIndexSize: 4,
      version: 2,
      vertexIndexSize: 4,
    },
    indices: new Uint8Array(),
    joints: [],
    materials: [],
    morphs: [{
      category: PmxObject.Morph.Category.Other,
      elements: [{
        ambient: [1, 1, 1],
        diffuse: [1, 1, 1, 0.5],
        edgeColor: [1, 1, 1, 1],
        edgeSize: 1,
        index: 0,
        shininess: 1,
        specular: [1, 1, 1],
        sphereTextureColor: [1, 1, 1, 1],
        textureColor: [1, 1, 1, 1],
        toonTextureColor: [1, 1, 1, 1],
        type: PmxObject.Morph.MaterialMorph.Type.Multiply,
      }],
      englishName: 'fade',
      name: 'fade',
      type: PmxObject.Morph.Type.MaterialMorph,
    }],
    rigidBodies: [],
    softBodies: [],
    textures: [],
    vertices: [],
  }, mesh)
}

/** Runs one frame in the order of the MMD scene. */
function renderFrame(mmd: MMD, fadeWeight: number, overrides: Record<string, number>): void {
  mmd.mesh.morphTargetInfluences![0] = fadeWeight
  restoreMMDMaterialOpacity(mmd.mesh)
  mmd.update(1 / 60)
  applyMMDMaterialOpacity(mmd.mesh, overrides)
}

function countDisposals(resource: BufferGeometry | MeshBasicMaterial | MeshDepthMaterial | MeshDistanceMaterial | MMDToonMaterial) {
  let count = 0
  resource.addEventListener('dispose', () => count++)
  return () => count
}

describe('mmd surface materials', () => {
  it('keeps generated outline materials out of the settings catalog and live controls', () => {
    const root = new Group()
    const surface = new MMDToonMaterial(createDescriptor('skin', 0.8))
    const outline = new MeshPhongMaterial({ opacity: 0.35, transparent: true })
    outline.name = 'skin:outline'
    const mesh = new Mesh(new BufferGeometry(), surface)
    mesh.add(new Mesh(mesh.geometry, outline))
    root.add(mesh)

    prepareMMDMaterials(root)
    setMMDMaterialGlow(root, 0.7)
    applyMMDMaterialOpacity(root, { 'skin': 0.4, 'skin:outline': 0.1 })

    expect(collectMMDMaterials(root)).toEqual([
      { index: 0, label: 'skin', name: 'skin' },
    ])
    expect(surface.emissiveIntensity).toBe(0.7)
    expect(surface.opacity).toBe(0.4)
    expect(surface.transparent).toBe(true)
    expect(outline.emissiveIntensity).toBe(1)
    expect(outline.opacity).toBe(0.35)
  })

  it('restores each surface material authored opacity and transparency', () => {
    const surface = new MMDToonMaterial(createDescriptor('glass', 0.6))
    const root = new Mesh(new BufferGeometry(), surface)

    applyMMDMaterialOpacity(root, { glass: 0.2 })
    applyMMDMaterialOpacity(root, {})

    expect(surface.opacity).toBe(0.6)
    expect(surface.transparent).toBe(true)
  })

  // https://github.com/moeru-ai/airi/pull/3966#discussion_r5061856573
  //
  // ROOT CAUSE:
  //
  // three-mmd stores the material opacity when a material morph first becomes active.
  // Each later change of the morph weight writes an opacity from that stored value.
  // AIRI applied its overrides only when the setting changed, so the morph replaced them.
  //
  // We fixed this by hiding the override from three-mmd and applying it after each update.
  it('keeps an opacity override that changes while a material morph is active', () => {
    const surface = new MMDToonMaterial(createDescriptor('skin'))
    const mmd = createFadeMorphModel(surface)

    renderFrame(mmd, 0.5, { skin: 0.8 })
    renderFrame(mmd, 0.6, { skin: 0.4 })

    expect(surface.opacity).toBe(0.4)
    expect(surface.transparent).toBe(true)
  })

  it('returns to the morphed opacity when an override is removed', () => {
    const surface = new MMDToonMaterial(createDescriptor('skin'))
    const mmd = createFadeMorphModel(surface)

    renderFrame(mmd, 1, { skin: 0.8 })
    applyMMDMaterialOpacity(mmd.mesh, {})
    expect(surface.opacity).toBe(0.5)

    renderFrame(mmd, 0, {})
    expect(surface.opacity).toBe(1)
    expect(surface.transparent).toBe(false)
  })

  it('does not rebuild the material on frames that change nothing', () => {
    const surface = new MMDToonMaterial(createDescriptor('skin'))
    const mmd = createFadeMorphModel(surface)

    renderFrame(mmd, 1, { skin: 0.8 })
    const version = surface.version
    renderFrame(mmd, 1, { skin: 0.8 })

    expect(surface.version).toBe(version)
  })
})

describe('mmd GPU resource disposal', () => {
  it('disposes shared geometry, render materials, and custom shadow materials once', () => {
    const geometry = new BufferGeometry()
    const surface = new MMDToonMaterial(createDescriptor('surface'))
    const outline = new MeshBasicMaterial()
    const depth = new MeshDepthMaterial()
    const distance = new MeshDistanceMaterial()
    const mesh = new Mesh(geometry, surface)
    mesh.customDepthMaterial = depth
    mesh.customDistanceMaterial = distance
    mesh.add(new Mesh(geometry, outline))

    const geometryDisposals = countDisposals(geometry)
    const surfaceDisposals = countDisposals(surface)
    const outlineDisposals = countDisposals(outline)
    const depthDisposals = countDisposals(depth)
    const distanceDisposals = countDisposals(distance)

    disposeMMDObject(mesh)

    expect(geometryDisposals()).toBe(1)
    expect(surfaceDisposals()).toBe(1)
    expect(outlineDisposals()).toBe(1)
    expect(depthDisposals()).toBe(1)
    expect(distanceDisposals()).toBe(1)
  })
})
