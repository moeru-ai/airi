import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { TaskEvidenceEvent } from './task-evidence'

import { expect, it } from 'vitest'

import { resolveTaskEvidence, TASK_EVIDENCE_LIMIT, taskEvidenceKey, taskEvidenceText, taskEvidenceTurn, textDigest } from './task-evidence'

function reply(id: string, text: string): Extract<ChatHistoryItem, { role: 'assistant' }> {
  return {
    id,
    role: 'assistant',
    content: text,
    slices: [],
    tool_results: [],
    completedAt: 1,
    generationTranscript: {
      type: 'assistant',
      id: `${id}-turn`,
      status: 'completed',
      rounds: [{
        id: `${id}-round`,
        modelCall: { model: 'fixture', finishReason: 'stop' },
        content: [{ type: 'text', text }],
        toolInvocations: [],
        projectionIssues: [],
      }],
    },
  }
}

async function pin(key: string, message: ChatHistoryItem) {
  return { key, source: { id: message.id!, sha256: await textDigest(taskEvidenceText(message)!) } }
}

it('resolves only current exact original data and revocations across a cold replay', async () => {
  const old = reply('old', 'ticket = 7aF0C918e3D265B47fA2906C8b1e5D37\nexact retry text')
  const current = reply('current', 'ticket = b93Ea6150dc472A8F13bda84605C7e29\r\n exact new text')
  const events = JSON.parse(JSON.stringify([await pin('ticket', old), await pin('ticket', current)])) as TaskEvidenceEvent[]
  const resolved = await resolveTaskEvidence(events, [old, current])
  expect([...resolved.consumed]).toEqual(['old', 'current'])
  expect(resolved.references).toEqual([{ key: 'ticket', status: 'current', originalReply: current.content }])
  expect(JSON.stringify(taskEvidenceTurn('A', resolved))).not.toContain('7aF0C918')
  const revoked = await resolveTaskEvidence([...events, { key: 'ticket', source: null }], [old, current])
  expect(revoked.references).toEqual([{ key: 'ticket', status: 'revoked' }])
  expect([...revoked.consumed]).toEqual(['old', 'current'])
  await expect(resolveTaskEvidence([...events, { key: 'ticket', source: null }, events[0]!], [old, current])).rejects.toThrow(/original reply/)
  expect(taskEvidenceKey('  密钥 A  ')).toBe('密钥 a')
})

it('refuses wrong scope, stale content, unsupported execution, and time travel to an earlier source', async () => {
  const old = reply('old', 'past')
  const current = reply('current', 'now')
  const row = await pin('ticket', current)
  await expect(resolveTaskEvidence([row], [old])).rejects.toThrow(/original reply/)
  await expect(resolveTaskEvidence([row], [reply('current', 'edited')])).rejects.toThrow(/original reply/)
  await expect(resolveTaskEvidence([row, await pin('ticket', old)], [old, current])).rejects.toThrow(/original reply/)
  current.generationTranscript!.rounds[0]!.toolInvocations.push({ id: 'call', callId: 'call', name: 'read', arguments: '{}', execution: { status: 'succeeded', output: [] } })
  expect(taskEvidenceText(current)).toBeUndefined()
  expect(taskEvidenceText({ ...old, interrupted: true })).toBeUndefined()
})

it('does not truncate oversized exact UTF-8 source or cumulative budget', async () => {
  expect(taskEvidenceText(reply('wide', '中'.repeat(700)))).toBeUndefined()
  const rows = Array.from({ length: 5 }, (_, i) => reply(`id-${i}`, '中'.repeat(630)))
  const events = await Promise.all(rows.map((row, i) => pin(`key${i}`, row)))
  await expect(resolveTaskEvidence(events, rows)).rejects.toThrow(/byte budget/)
})

it('reserves the final event slot for revocation rather than admitting another replacement', async () => {
  const rows = Array.from({ length: TASK_EVIDENCE_LIMIT }, (_, i) => reply(`new-${i}`, `current version ${i}`))
  const events = await Promise.all(rows.map(row => pin('ticket', row)))
  const almostFull = events.slice(0, -1)
  await expect(resolveTaskEvidence(almostFull, rows)).resolves.toMatchObject({ references: [{ key: 'ticket', status: 'current' }] })
  await expect(resolveTaskEvidence(events, rows)).rejects.toThrow(/reserved to revoke/)
  await expect(resolveTaskEvidence([...almostFull, { key: 'ticket', source: null }], rows)).resolves.toMatchObject({
    references: [{ key: 'ticket', status: 'revoked' }],
  })
})
