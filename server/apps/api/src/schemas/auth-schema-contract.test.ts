import { user } from '@proj-airi/auth-shared'
import { getTableColumns } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

describe('better Auth schema contract', () => {
  it('keeps the application-owned last_seen_at user column', () => {
    const columns = getTableColumns(user)

    expect(columns.lastSeenAt).toBeDefined()
    expect(columns.lastSeenAt.name).toBe('last_seen_at')
    expect(columns.lastSeenAt.notNull).toBe(false)
  })

  it('keeps the management-owned account_type and metadata user columns', () => {
    const columns = getTableColumns(user)

    expect(columns.accountType).toBeDefined()
    expect(columns.accountType.name).toBe('account_type')
    expect(columns.accountType.notNull).toBe(true)
    expect(columns.accountType.default).toBe('user')

    expect(columns.metadata).toBeDefined()
    expect(columns.metadata.name).toBe('metadata')
    expect(columns.metadata.notNull).toBe(false)
  })
})
