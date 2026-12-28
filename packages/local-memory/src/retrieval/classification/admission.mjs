// These cues supplement trusted source labels. Multilingual sensitivity coverage requires review.
const sensitivityCue = /\bdiagnos(?:is|ed)\b|\bmedical\b|\bbank account\b|निदान|চিকিৎসা|診断|ilaaj/iu
const secretCue = /\b(?:password|access[_ -]?token|api[_ -]?key)\s*[:=]\s*\S/iu

export function admitClassification(input, sourceLabels) {
  if (!['user', 'trusted_event', 'derived'].includes(input.origin) || secretCue.test(input.text))
    return 'denied'
  if (input.origin === 'derived' && (!sourceLabels.length || sourceLabels.some(label => !['normal', 'sensitive'].includes(label))))
    return 'quarantine'
  if (!['normal', 'sensitive'].includes(input.reviewedLabel))
    return 'quarantine'
  if (input.reviewedLabel === 'sensitive' || sourceLabels.includes('sensitive') || sensitivityCue.test(input.text))
    return 'sensitive'
  return 'normal'
}
