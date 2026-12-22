import type { AudioPlayback, PlaybackClip } from '@proj-airi/pipelines-audio'

import { createQueue } from '@proj-airi/stream-kit'

/**
 * Plays one response at a time, in the order that responses supply their first clip.
 * A silent response never joins the queue.
 */
export function createSerializedPlayback<TNode = never>(inner: AudioPlayback<TNode>): AudioPlayback<TNode> {
  const groups = createQueue<() => Promise<void>>({
    handlers: [({ data }) => data()],
  })

  return {
    nowMs: () => inner.nowMs(),
    output: inner.output,
    connect: inner.connect,
    openGroup(label: string) {
      const group = inner.openGroup(label)
      const released = Promise.withResolvers<void>()
      const ready = Promise.withResolvers<void>()
      let queued = false

      return {
        id: group.id,
        label: group.label,
        async enqueue(clip: PlaybackClip) {
          if (!queued) {
            queued = true
            groups.enqueue(() => {
              ready.resolve()
              return released.promise
            })
          }
          await ready.promise
          return group.enqueue(clip)
        },
        async finish() {
          // Pending clips must enter the driver before finish seals the group.
          if (queued)
            await ready.promise
          return group.finish().finally(released.resolve)
        },
        async stop(options: { fadeMs: number }) {
          // The driver validates the fade and seals the group before it returns.
          // Wake pending clips so the sealed group can discard their streams.
          const stopping = group.stop(options)
          ready.resolve()
          return stopping.finally(released.resolve)
        },
      }
    },
  }
}
