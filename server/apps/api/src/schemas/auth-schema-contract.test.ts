import { emailDomainRule, user } from '@proj-airi/auth-shared'
import { getTableColumns } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

describe('better Auth schema contract', () => {
  it('keeps the application-owned last_seen_at user column', () => {
    const columns = getTableColumns(user)

    expect(columns.lastSeenAt).toBeDefined()
    expect(columns.lastSeenAt.name).toBe('last_seen_at')
    expect(columns.lastSeenAt.notNull).toBe(false)
  })

  it('keeps the shared email_domain_rules override table contract', () => {
    const columns = getTableColumns(emailDomainRule)

    expect(columns.domain.name).toBe('domain')
    expect(columns.domain.primary).toBe(true)
    expect(columns.action.name).toBe('action')
    expect(columns.action.notNull).toBe(true)
    expect(columns.note.name).toBe('note')
    expect(columns.note.notNull).toBe(true)
    expect(columns.updatedBy.name).toBe('updated_by')
    expect(columns.updatedBy.notNull).toBe(true)
    expect(columns.createdAt.name).toBe('created_at')
    expect(columns.updatedAt.name).toBe('updated_at')
  })
})
