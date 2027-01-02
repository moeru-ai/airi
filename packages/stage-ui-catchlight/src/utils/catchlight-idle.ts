export type CatchlightIdleMode = 'random' | 'clip' | 'none'

/** The clips that the idle setting plays. A clip with a name that starts with `idle` is an idle clip. */
export function catchlightIdlePool(mode: CatchlightIdleMode, clip: string, clips: readonly string[]): string[] {
  if (mode === 'random')
    return clips.filter(name => name.startsWith('idle'))
  if (mode === 'clip' && clips.includes(clip))
    return [clip]

  return []
}

/** Picks a clip at random. The current clip does not repeat when the pool has a second clip. */
export function nextCatchlightIdleClip(pool: readonly string[], current?: string): string | undefined {
  const others = pool.length > 1 ? pool.filter(clip => clip !== current) : pool
  return others[Math.floor(Math.random() * others.length)]
}
