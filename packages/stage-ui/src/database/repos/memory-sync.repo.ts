import { CHARACTER_MEMORIES_FEED } from '../../libs/account-sync/document-feed'
import { scrubMemoryMirror, withoutErasedFields, withoutErasedState } from '../../libs/memory-sync'
import { documentMirrorRepo } from './account-sync.repo'
import { documentSyncRepo } from './document-sync.repo'

/**
 * Both local caches retain memory text, even after sign-out. Never wait for a network sync to remove it.
 * The caller holds the memory sync lock until both writes settle.
 */
export async function scrubMemorySyncCopies(ownerId: string, erased: ReadonlySet<string>) {
  if (!erased.size)
    return
  const results = await Promise.allSettled([
    documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, ownerId).then(async (state) => {
      if (!state)
        return
      const next = withoutErasedState(state, erased)
      if (Object.entries(state.documents).some(([id, doc]) => Object.keys(doc.fields).length !== Object.keys(next.documents[id].fields).length))
        await documentSyncRepo.saveState(CHARACTER_MEMORIES_FEED.name, ownerId, next)
    }),
    documentMirrorRepo.get(CHARACTER_MEMORIES_FEED, ownerId).then(async (record) => {
      if (Object.values(record.documents).some(doc => withoutErasedFields(doc, erased).fields.length !== doc.fields.length))
        await scrubMemoryMirror(documentMirrorRepo, ownerId, erased)
    }),
  ])
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length)
    throw new AggregateError(errors, 'Failed to remove erased memories from local sync data.')
}
