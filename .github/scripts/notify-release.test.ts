import type { FetchLike } from './notify-release'

import { describe, expect, it, vi } from 'vitest'

import {
  buildLarkCard,
  formatTelegramHtml,
  planReleaseNotification,
  planWorkflowRunNotification,
  sendLarkNotification,
  sendTelegramNotification,
  summarizeReleaseBody,
} from './notify-release'

describe('summarizeReleaseBody', () => {
  it('removes the trailing Full Changelog line and collapses extra blank lines', () => {
    const body = [
      '## v0.16.0 Highlights',
      '',
      '',
      '- Added magnetic floating chat.',
      '- Fixed local model loading.',
      '',
      '**Full Changelog**: https://github.com/moeru-ai/airi/compare/v0.15.4...v0.16.0',
    ].join('\n')

    expect(summarizeReleaseBody(body)).toBe([
      '## v0.16.0 Highlights',
      '',
      '- Added magnetic floating chat.',
      '- Fixed local model loading.',
    ].join('\n'))
  })

  it('truncates long bodies cleanly under the limit', () => {
    const body = Array.from({ length: 30 }, (_, index) => `- Change line ${index + 1} with extra text`).join('\n')
    const excerpt = summarizeReleaseBody(body, 140)

    expect(excerpt).toBeDefined()
    expect(excerpt!.length).toBeLessThanOrEqual(140)
    expect(excerpt!.endsWith('\n...')).toBe(true)
  })
})

describe('planReleaseNotification', () => {
  const baseRelease = {
    tag_name: 'v0.16.0',
    html_url: 'https://github.com/moeru-ai/airi/releases/tag/v0.16.0',
    body: '## v0.16.0 Highlights\n\n- New chat layout.',
    draft: false,
  }

  it('plans a Canary notification when a pre-release is published', () => {
    const plan = planReleaseNotification({
      action: 'published',
      release: { ...baseRelease, prerelease: true },
      sender: { login: 'octocat' },
      repository: { full_name: 'moeru-ai/airi' },
    })

    expect(plan.skipReason).toBeUndefined()
    expect(plan.notification?.tone).toBe('info')
    expect(plan.notification?.title).toBe('AIRI v0.16.0 Pre-release Published')
    expect(plan.notification?.excerpt).toContain('New chat layout.')
  })

  it('plans a Stable notification when a release becomes stable', () => {
    const plan = planReleaseNotification({
      action: 'released',
      release: { ...baseRelease, prerelease: false },
      sender: { login: 'octocat' },
      repository: { full_name: 'moeru-ai/airi' },
    })

    expect(plan.skipReason).toBeUndefined()
    expect(plan.notification?.tone).toBe('success')
    expect(plan.notification?.title).toBe('AIRI v0.16.0 Stable Release Published')
  })

  it('skips published for non-prereleases to avoid duplicating the released event', () => {
    const plan = planReleaseNotification({
      action: 'published',
      release: { ...baseRelease, prerelease: false },
      sender: { login: 'octocat' },
      repository: { full_name: 'moeru-ai/airi' },
    })

    expect(plan.notification).toBeUndefined()
    expect(plan.skipReason).toContain('released')
  })

  it('skips draft releases', () => {
    const plan = planReleaseNotification({
      action: 'published',
      release: { ...baseRelease, draft: true, prerelease: true },
    })

    expect(plan.notification).toBeUndefined()
    expect(plan.skipReason).toContain('Draft')
  })
})

describe('planWorkflowRunNotification', () => {
  it('skips scheduled Nightly runs and regular main push runs', () => {
    expect(planWorkflowRunNotification({
      action: 'completed',
      workflow_run: {
        name: 'Release Tamagotchi',
        event: 'schedule',
        head_branch: 'main',
        conclusion: 'success',
      },
    }).notification).toBeUndefined()

    expect(planWorkflowRunNotification({
      action: 'completed',
      workflow_run: {
        name: 'Release Tamagotchi',
        event: 'push',
        head_branch: 'main',
        conclusion: 'success',
      },
    }).notification).toBeUndefined()
  })

  it('skips workflow runs whose conclusion is skipped', () => {
    const plan = planWorkflowRunNotification({
      action: 'completed',
      workflow_run: {
        name: 'Release Pocket (iOS)',
        event: 'release',
        head_branch: 'v0.16.0',
        conclusion: 'skipped',
      },
    })

    expect(plan.notification).toBeUndefined()
  })

  it('notifies for tag push workflows such as npm and Docker releases', () => {
    const plan = planWorkflowRunNotification({
      action: 'completed',
      workflow_run: {
        name: 'Release',
        event: 'push',
        head_branch: 'v0.16.0',
        conclusion: 'success',
        html_url: 'https://github.com/moeru-ai/airi/actions/runs/12345',
        actor: { login: 'octocat' },
      },
      repository: { full_name: 'moeru-ai/airi' },
    })

    expect(plan.notification?.tone).toBe('success')
    expect(plan.notification?.title).toBe('Release (v0.16.0) Succeeded')
  })

  it('summarizes passed, failed, and cancelled jobs for a release workflow failure', () => {
    const plan = planWorkflowRunNotification(
      {
        action: 'completed',
        workflow_run: {
          name: 'Release Tamagotchi',
          event: 'release',
          head_branch: 'v0.16.0',
          conclusion: 'failure',
          html_url: 'https://github.com/moeru-ai/airi/actions/runs/999',
          triggering_actor: { login: 'octocat' },
        },
        repository: { full_name: 'moeru-ai/airi' },
      },
      [
        { name: 'Build macOS', conclusion: 'success' },
        { name: 'Publish Bundle', conclusion: 'success' },
        { name: 'Publish Distribution (linux-x64)', conclusion: 'failure' },
        { name: 'Publish Distribution (osx)', conclusion: 'cancelled' },
        { name: 'Promote Canary to Stable', conclusion: 'skipped' },
      ],
    )

    expect(plan.notification?.tone).toBe('failure')
    expect(plan.notification?.title).toBe('Release Tamagotchi (v0.16.0) Failed')
    expect(plan.notification?.details).toEqual([
      'Jobs: 2 passed, 1 failed, 1 cancelled, 1 skipped',
      'Failed: Publish Distribution (linux-x64)',
      'Cancelled: Publish Distribution (osx)',
    ])
  })
})

describe('delivery formatting and HTTP clients', () => {
  const sampleNotification = planReleaseNotification({
    action: 'published',
    release: {
      tag_name: 'v0.16.0',
      html_url: 'https://github.com/moeru-ai/airi/releases/tag/v0.16.0',
      body: 'Fixed <tag> & "quotes" handling.',
      prerelease: true,
    },
    sender: { login: 'octocat' },
    repository: { full_name: 'moeru-ai/airi' },
  }).notification!

  it('escapes HTML characters for Telegram messages', () => {
    const html = formatTelegramHtml(sampleNotification)

    expect(html).toContain('<b>AIRI v0.16.0 Pre-release Published</b>')
    expect(html).toContain('Fixed &lt;tag&gt; &amp; "quotes" handling.')
    expect(html).toContain('<a href="https://github.com/moeru-ai/airi/releases/tag/v0.16.0">Release page</a>')
  })

  it('builds a valid Lark Card JSON 2.0 payload', () => {
    const card = buildLarkCard(sampleNotification)

    expect(card.schema).toBe('2.0')
    expect(card.header.template).toBe('orange')
    expect(card.header.title.content).toBe('AIRI v0.16.0 Pre-release Published')
    expect(card.body.elements[0]?.content).toContain('[Release page](https://github.com/moeru-ai/airi/releases/tag/v0.16.0)')
  })

  it('sends Telegram sendMessage with message_thread_id when configured', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))

    await sendTelegramNotification(
      {
        botToken: 'test-token',
        chatId: '-1000000000000',
        messageThreadId: 12345,
      },
      sampleNotification,
      fetchMock,
    )

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.telegram.org/bottest-token/sendMessage')
    const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(parsed.chat_id).toBe('-1000000000000')
    expect(parsed.message_thread_id).toBe(12345)
    expect(parsed.parse_mode).toBe('HTML')
  })

  it('authenticates with Lark and sends an interactive card to the configured chat', async () => {
    const fetchMock = vi.fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant-token' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { message_id: 'om_example' } }), { status: 200 }))

    await sendLarkNotification(
      {
        appId: 'cli_example',
        appSecret: 'example-secret',
        chatId: 'oc_example_chat',
        baseUrl: 'https://open.larksuite.com/',
      },
      sampleNotification,
      fetchMock,
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=chat_id')

    const messageInit = fetchMock.mock.calls[1]?.[1]
    const messagePayload = JSON.parse(String(messageInit?.body)) as { receive_id: string, msg_type: string, content: string }
    expect(messagePayload.receive_id).toBe('oc_example_chat')
    expect(messagePayload.msg_type).toBe('interactive')
    expect(JSON.parse(messagePayload.content).schema).toBe('2.0')
  })
})
