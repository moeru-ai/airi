import type { K2DModel } from './k2d-bundle'

/** Resolve layer conventions and fit metadata before allocating meshes. */
export function compileBindings(model: K2DModel) {
  const names = new Set(model.layers.map(layer => layer.name))
  const arms = new Set(model.limbs.arms.map(arm => arm.side))
  if (arms.size !== model.limbs.arms.length || model.limbs.arms.some(arm => !names.has(arm.layer)))
    throw new Error('K2D_INVALID_ARM')
  const cloth = new Set(model.physics.flatMap(group => group.layers))
  for (const name of cloth) {
    if (!names.has(name))
      throw new Error('K2D_INVALID_CLOTH')
  }
  const suppressed = new Set<string>()
  const casters = new Set<string>()
  const attachments = new Map<string, { side: number, dress: boolean }>()
  const crops = new Map<string, { bottom: number, band: number }>()
  const liveBangs = ['前髪1', '輪郭ベース', '前髪1影'].every(name => names.has(name))
    && model.layers.some(layer => layer.path === '頭/前髪' && !layer.hidden)
  const height = model.size[1]
  for (const layer of model.layers) {
    if (layer.limbSide && !arms.has(layer.limbSide))
      throw new Error('K2D_INVALID_ARM')
    if (liveBangs && layer.path === '頭/顔/輪郭/前髪影')
      suppressed.add(layer.name)
    if (liveBangs && layer.path === '頭/前髪')
      casters.add(layer.name)
    const side = layer.limbSide
    const cuff = layer.name === '袖口リボンR' && (side !== undefined || layer.dressHem)
    if (cuff && side !== undefined)
      attachments.set(layer.name, { side, dress: !!layer.dressHem })
    if (model.utoFitVersion && (layer.legUnderHem || cloth.has(layer.name) || cuff)) {
      // Fit revision 1 places the cuff edge eleven source pixels below the crop.
      const bottom = cuff ? layer.y + layer.h + 11 * height / 2048 : height
      crops.set(layer.name, { bottom, band: 80 * height / 2048 })
    }
  }
  const fringeShade = {
    enabled: liveBangs,
    strength: Math.min(26, Math.max(0, model.fringeShade?.strength ?? 13)),
    softness: Math.min(8, Math.max(1, model.fringeShade?.softness ?? 4)),
  }
  return { suppressed, casters, liveBangs, fringeShade, attachments, crops }
}
