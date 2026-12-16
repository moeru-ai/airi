import type { InboxMessage } from './inbox-presentation'

import { describe, expect, it } from 'vitest'

import { isRenderableInboxMessage, presentInboxMessages } from './inbox-presentation'

const t = (key: string) => key

function operatorMessage(params: Record<string, unknown>, id = 'm1'): InboxMessage {
  return { id, kind: 'operator.message', params, readAt: '', createdAt: '2026-12-06T08:00:00Z' }
}

describe('operator inbox messages', () => {
  it('shows the operator text in full with an HTTPS button', () => {
    const [view] = presentInboxMessages([operatorMessage({
      title: '想听听你对 AIRI 的看法',
      body: '第一行\n第二行',
      actionUrl: 'https://example.com/survey',
      actionLabel: '填写问卷',
    })], t, 'zh-Hans')

    expect(view).toMatchObject({
      title: '想听听你对 AIRI 的看法',
      body: '第一行\n第二行',
      fullBody: true,
      action: { url: 'https://example.com/survey', label: '填写问卷' },
      unread: true,
    })
  })

  it('shows a message without a link and drops invalid params', () => {
    const messages = [
      operatorMessage({ title: 'Plain', body: 'No link' }, 'plain'),
      operatorMessage({ title: 'Bad link', body: 'x', actionUrl: 'javascript:alert(1)', actionLabel: 'Go' }, 'script'),
      operatorMessage({ title: 'Plain http', body: 'x', actionUrl: 'http://example.com', actionLabel: 'Go' }, 'http'),
      operatorMessage({ title: '', body: 'x' }, 'empty-title'),
    ]

    const views = presentInboxMessages(messages, t, 'en')
    expect(views.map(view => view.id)).toEqual(['plain'])
    expect(views[0]?.action).toBeUndefined()
    expect(messages.map(isRenderableInboxMessage)).toEqual([true, false, false, false])
  })

  it('needs both the link and its label to show a button', () => {
    const [view] = presentInboxMessages([operatorMessage({ title: 'Half', body: 'x', actionUrl: 'https://example.com' })], t, 'en')
    expect(view?.action).toBeUndefined()
  })
})
