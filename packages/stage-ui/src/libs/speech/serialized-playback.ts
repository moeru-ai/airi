import type { AudioPlayback, PlaybackClip } from '@proj-airi/pipelines-audio'

/**
 * Plays one response at a time, in the order that responses supply their first clip.
 * A silent response never joins the queue.
 */
export function createSerializedPlayback<TNode = never>(inner: AudioPlayback<TNode>): AudioPlayback<TNode> {
  let gate = Promise.resolve()

  return {
    nowMs: () => inner.nowMs(),
    output: inner.output,
    connect: inner.connect,
    openGroup(label: string) {
      const group = inner.openGroup(label)
      const released = Promise.withResolvers<void>()
      let ready: Promise<void> | undefined

      return {
        id: group.id,
        label: group.label,
        async enqueue(clip: PlaybackClip) {
          if (!ready) {
            // A stop seals this group immediately. Later groups still wait for every earlier response.
            ready = Promise.race([gate, released.promise])
            gate = gate.then(() => released.promise)
          }
          await ready
          return group.enqueue(clip)
        },
        async finish() {
          try {
            // Let every pending enqueue reach the driver before finish seals the group.
            if (ready)
              await ready
            return await group.finish()
          }
          finally {
            released.resolve()
          }
        },
        async stop(options: { fadeMs: number }) {
          try {
            return await group.stop(options)
          }
          finally {
            released.resolve()
          }
        },
      }
    },
  }
}
