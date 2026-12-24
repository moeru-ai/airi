const EMOTION_EXPRESSION_CANDIDATES: Record<string, readonly string[]> = {
  happy: ['happy', 'smile', 'laugh', 'excited', 'cute'],
  sad: ['sad', 'crying', 'gloomy', 'gloom', 'puppy eyes'],
  angry: ['angry', 'frustrated', 'pout'],
  think: ['think', 'confused', 'suspicious', 'deadpan'],
  surprised: ['surprised', 'shocked', 'scared'],
  awkward: ['awkward', 'nervous', 'shy', 'flustered', 'shy blush'],
  question: ['question', 'confused', 'suspicious'],
  curious: ['curious', 'starry', 'excited', 'confused'],
}

/**
 * Resolves an AIRI emotion name to a face expression present in a Layer2D model.
 * Returns `undefined` for `neutral` or when no matching expression exists.
 */
export function resolveLayer2DExpression(emotion: string, availableExpressions: readonly string[]): string | undefined {
  const normalized = emotion.trim().toLowerCase()
  if (!normalized || normalized === 'neutral')
    return undefined

  const lookup = new Map<string, string>()
  for (const name of availableExpressions)
    lookup.set(name.toLowerCase(), name)

  const exact = lookup.get(normalized)
  if (exact)
    return exact

  const candidates = EMOTION_EXPRESSION_CANDIDATES[normalized]
  if (!candidates)
    return undefined

  for (const candidate of candidates) {
    const matched = lookup.get(candidate)
    if (matched)
      return matched
  }

  return undefined
}
