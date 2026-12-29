import type { MMDToonMaterial } from '@moeru/three-mmd/materials/toon'
import type { BufferGeometry, Material, Object3D } from 'three'

import { Mesh } from 'three'

/** The opacity that three-mmd last evaluated, for each surface that shows an override instead. */
const runtimeOpacities = new WeakMap<MMDToonMaterial, number>()

function forEachMMDMaterial(root: Object3D, visit: (material: MMDToonMaterial) => void): void {
  root.traverse((object) => {
    if (!(object instanceof Mesh))
      return

    const materials = Array.isArray(object.material) ? object.material : [object.material]
    for (const material of materials) {
      if ('isMMDMaterial' in material && material.isMMDMaterial === true)
        visit(material)
    }
  })
}

/**
 * Applies AIRI's albedo-glow policy to loader-owned MMD surfaces.
 *
 * Generated outline and shadow-pass materials remain under three-mmd's
 * control, while all render meshes opt out of bind-pose frustum culling.
 */
export function prepareMMDMaterials(root: Object3D, glow = 0.45): void {
  root.traverse((object) => {
    if (object instanceof Mesh)
      object.frustumCulled = false
  })

  forEachMMDMaterial(root, (material) => {
    if (material.map) {
      material.emissiveMap = material.map
      material.emissive.setScalar(1)
    }
    else {
      material.emissiveMap = null
      material.emissive.copy(material.color)
    }

    material.emissiveIntensity = glow
    material.needsUpdate = true
  })
}

/** Updates AIRI's live albedo-glow setting without modifying outline passes. */
export function setMMDMaterialGlow(root: Object3D, glow: number): void {
  forEachMMDMaterial(root, (material) => {
    material.emissiveIntensity = glow
  })
}

/** Returns user-configurable surface materials in loader traversal order. */
export function collectMMDMaterials(root: Object3D): { name: string, label: string, index: number }[] {
  const descriptors: { name: string, label: string, index: number }[] = []
  forEachMMDMaterial(root, (material) => {
    const index = descriptors.length
    descriptors.push({
      name: material.name,
      label: material.name || `Material ${index}`,
      index,
    })
  })
  return descriptors
}

/**
 * Gives the opacity of overridden surfaces back to three-mmd.
 *
 * Call it before each `MMD.update`. three-mmd reads the material opacity as the
 * base of its material morphs, so it must not see an AIRI override.
 */
export function restoreMMDMaterialOpacity(root: Object3D): void {
  forEachMMDMaterial(root, (material) => {
    const opacity = runtimeOpacities.get(material)
    if (opacity === undefined)
      return

    material.opacity = opacity
    runtimeOpacities.delete(material)
  })
}

/**
 * Applies named opacity overrides to MMD surfaces.
 *
 * Call it after each `MMD.update`, because a material morph writes the opacity.
 * A surface without an override shows the opacity that three-mmd evaluated.
 * Outline alpha remains owned by three-mmd.
 */
export function applyMMDMaterialOpacity(root: Object3D, overrides: Record<string, number>): void {
  restoreMMDMaterialOpacity(root)

  forEachMMDMaterial(root, (material) => {
    const override = overrides[material.name]
    if (override !== undefined) {
      // Meshes can share a material. Do not record the override on a second visit.
      if (!runtimeOpacities.has(material))
        runtimeOpacities.set(material, material.opacity)
      material.opacity = override
    }

    const wasTransparent = material.transparent
    material.updateAlpha()
    // The shader depends on `transparent`. Skip the rebuild on frames that do not change it.
    if (material.transparent !== wasTransparent)
      material.needsUpdate = true
  })
}

/**
 * Releases GPU resources owned by an MMD object tree exactly once.
 *
 * three-mmd outline meshes can share geometry with their surface, while SDEF
 * depth and distance materials live outside `Mesh.material`; both cases are
 * accounted for explicitly.
 */
export function disposeMMDObject(root: Object3D): void {
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()

  root.traverse((object) => {
    if (!(object instanceof Mesh))
      return

    geometries.add(object.geometry)
    const renderMaterials = Array.isArray(object.material) ? object.material : [object.material]
    for (const material of renderMaterials)
      materials.add(material)

    if (object.customDepthMaterial)
      materials.add(object.customDepthMaterial)
    if (object.customDistanceMaterial)
      materials.add(object.customDistanceMaterial)
  })

  for (const geometry of geometries)
    geometry.dispose()
  for (const material of materials)
    material.dispose()
}
