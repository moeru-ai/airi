import type { ChatAttachment, ChatHistoryItem, Conversation } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'

import { decodeBase64, encodeBase64 } from '@moeru/std/base64'
import { chatMessagesToTurns, streamFrom } from '@proj-airi/core-agent'
import { chat } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { afterEach, expect, it } from 'vitest'

import { chatAssetsRepo } from '../../database/repos/chat-assets.repo'
import { chatAssetIdFrom, chatAssetRef, storeChatAttachments } from '../../libs/chat-assets'
import { assertTaskMediaInput, assertTaskUserMedia, projectTaskMedia } from './task-context-media'

type User = Extract<ChatHistoryItem, { role: 'user' }>

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNl0AAAAASUVORK5CYII='
const SPOKEN = 'Completed speech fixture: the blue pin remained in place.'
const owners = new Set<string>()

function session() {
  const id = `task-media-${crypto.randomUUID()}`
  owners.add(id)
  return id
}

/** One 16 kHz mono PCM sample; there is no live microphone or transcription. */
function wav() {
  const buffer = new ArrayBuffer(46)
  const bytes = new Uint8Array(buffer)
  const words = new TextEncoder()
  bytes.set(words.encode('RIFF'), 0)
  bytes.set(words.encode('WAVEfmt '), 8)
  bytes.set(words.encode('data'), 36)
  const view = new DataView(buffer)
  view.setUint32(4, 38, true)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16_000, true)
  view.setUint32(28, 32_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  view.setUint32(40, 2, true)
  view.setInt16(44, 42, true)
  return encodeBase64(bytes)
}

function forMessage(message: User): Conversation {
  return { turns: chatMessagesToTurns([message], message.id) }
}

function imageMessage(ref: string, id = 'task-image-turn'): User {
  return {
    role: 'user',
    id,
    content: [
      { type: 'text', text: 'Inspect the attached fixture.' },
      { type: 'image_url', image_url: { url: ref, detail: 'low' } },
    ],
  }
}

afterEach(async () => {
  for (const owner of owners)
    await chatAssetsRepo.releaseOwner(owner)
  owners.clear()
})

it.each(['chat-completions', 'responses'] as const)('sends exact owned image bytes and the completed voice transcript over %s, with no raw audio', async (protocol) => {
  const sessionId = session()
  const recording = wav()
  const input: ChatAttachment[] = [
    { type: 'image', data: PNG, mimeType: 'image/png' },
    { type: 'audio', data: recording, mimeType: 'audio/wav', transcript: SPOKEN },
  ]
  await assertTaskMediaInput(input, { sessionId })
  const stored = (await storeChatAttachments(input, sessionId))!
  await assertTaskMediaInput(stored, { sessionId, stored: true })

  const message: User = {
    id: 'task-voice-turn',
    role: 'user',
    content: [
      { type: 'text', text: 'Review one image and my notes.' },
      { type: 'image_url', image_url: { url: stored[0].url!, detail: 'high' } },
      { type: 'input_audio', input_audio: { data: stored[1].url!, format: 'wav' } },
    ],
    audioTranscripts: [SPOKEN],
  }
  const source = forMessage(message)
  const original = JSON.stringify({ source, message })
  const projected = await projectTaskMedia(source, { sessionId, userMessages: [message], supportsVisionInput: true })
  const wire: string[] = []
  const fetchFixture = async (request: Request) => {
    wire.push(await request.text())
    const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixture done.' }] }
    const events = protocol === 'responses'
      ? [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { status: 'completed', output: [item] } }]
      : [{ choices: [{ index: 0, delta: { content: 'Fixture done.' }, finish_reason: 'stop' }] }]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const provider: GenerationProvider = { generation: model => protocol === 'responses'
    ? { protocol, webSearch: false, model: responses({ model, baseURL: 'https://task-media-fixture.invalid/v1/', fetch: fetchFixture }), config: { model, baseURL: 'https://task-media-fixture.invalid/v1/' } }
    : { protocol, model: chat({ model, baseURL: 'https://task-media-fixture.invalid/v1/', fetch: fetchFixture }), config: { model, baseURL: 'https://task-media-fixture.invalid/v1/' } } }
  await streamFrom({ model: 'fixture', chatProvider: provider, conversation: projected, options: { supportsTools: false } })

  expect(wire).toHaveLength(1)
  const parsed = JSON.parse(wire[0])
  const imageUrl = `data:image/png;base64,${PNG}`
  if (protocol === 'responses') {
    expect(parsed.input[0].content).toEqual([
      { type: 'input_text', text: 'Review one image and my notes.' },
      { type: 'input_image', image_url: imageUrl, detail: 'high' },
      { type: 'input_text', text: SPOKEN },
    ])
  }
  else {
    expect(parsed.messages[0].content).toEqual([
      { type: 'text', text: 'Review one image and my notes.' },
      { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
      { type: 'text', text: SPOKEN },
    ])
  }
  expect(wire[0]).not.toMatch(/airi-asset:|input_audio/)
  expect(wire[0]).not.toContain(recording)
  expect(JSON.stringify({ source, message })).toBe(original)
  expect(await chatAssetsRepo.get(chatAssetIdFrom(stored[1].url!)!)).toMatchObject({ owners: [sessionId], mimeType: 'audio/wav' })
})

it('refuses unowned or deleted assets without accepting a new direct reference', async () => {
  const owner = session()
  const other = session()
  const [image] = (await storeChatAttachments([{ type: 'image', data: PNG, mimeType: 'image/png' }], owner))!
  const ref = image.url!
  await expect(assertTaskMediaInput([image], { sessionId: owner })).rejects.toThrow(/attached explicitly/)
  await expect(assertTaskMediaInput([image], { sessionId: other, stored: true })).rejects.toThrow(/not owned/)
  const message = imageMessage(ref)
  const source = forMessage(message)
  await expect(projectTaskMedia(source, { sessionId: other, userMessages: [message], supportsVisionInput: true })).rejects.toThrow(/not owned/)

  await chatAssetsRepo.releaseOwner(owner)
  await expect(projectTaskMedia(source, { sessionId: owner, userMessages: [message], supportsVisionInput: true })).rejects.toThrow(/missing/)
})

it('rejects references that belong to another task in the same chat and ambiguous projected IDs', async () => {
  const sessionId = session()
  const [image] = (await storeChatAttachments([{ type: 'image', data: PNG, mimeType: 'image/png' }], sessionId))!
  const fromA = imageMessage(image.url!, 'task-A-image')
  const fromB: User = { role: 'user', id: 'task-B-image', content: 'B has no attachment.' }
  const projection = forMessage(fromA)
  await expect(projectTaskMedia(projection, { sessionId, userMessages: [fromB], supportsVisionInput: true })).rejects.toThrow(/original message/)
  const conflicting: User = { ...fromB, id: 'task-A-image-0' }
  await expect(projectTaskMedia(projection, { sessionId, userMessages: [fromA, conflicting], supportsVisionInput: true })).rejects.toThrow(/unambiguous/)
})

it('preserves ordinary link text but rejects unsupported media, modified slots, or unknown image capability', async () => {
  const sessionId = session()
  const [image] = (await storeChatAttachments([{ type: 'image', data: PNG, mimeType: 'image/png' }], sessionId))!
  const message = imageMessage(image.url!)
  const source = forMessage(message)
  await expect(projectTaskMedia(source, { sessionId, userMessages: [message] })).rejects.toThrow(/explicitly support/)
  await expect(projectTaskMedia(source, { sessionId, userMessages: [message], supportsVisionInput: false })).rejects.toThrow(/explicitly support/)
  const changed: Conversation = { turns: [{ type: 'user', id: message.id!, content: [{ type: 'image', url: image.url!, detail: 'high' }] }] }
  await expect(projectTaskMedia(changed, { sessionId, userMessages: [message], supportsVisionInput: true })).rejects.toThrow(/original attachment/)
  const file: Conversation = { turns: [{ type: 'user', id: 'unsupported', content: [{ type: 'file', url: 'https://task-media-fixture.invalid/file' }] }] }
  await expect(projectTaskMedia(file, { sessionId, userMessages: [] })).rejects.toThrow(/original message/)
  const link = forMessage({ id: 'link', role: 'user', content: 'See https://task-media-fixture.invalid/file.' })
  expect(await projectTaskMedia(link, { sessionId, userMessages: [] })).toBe(link)
  await expect(assertTaskMediaInput([{ type: 'image', url: 'https://task-media-fixture.invalid/img', mimeType: 'image/png' }], { sessionId })).rejects.toThrow(/attached explicitly/)
})

it('fails closed on pending or mismatched transcript slots and false MIME labels', async () => {
  const sessionId = session()
  const audio = { type: 'audio' as const, mimeType: 'audio/wav' as const, data: wav() }
  await expect(assertTaskMediaInput([{ ...audio, transcript: SPOKEN }], { sessionId, audioTranscriptPending: true })).rejects.toThrow(/completed transcript/)
  await expect(assertTaskMediaInput([audio], { sessionId })).rejects.toThrow(/completed transcript/)
  await expect(assertTaskMediaInput([{ type: 'image', data: PNG, mimeType: 'image/jpeg' }], { sessionId })).rejects.toThrow(/permitted MIME type/)
  const [stored] = (await storeChatAttachments([audio], sessionId))!
  const message: User = { role: 'user', id: 'unfinished', content: [{ type: 'input_audio', input_audio: { data: stored.url!, format: 'wav' } }] }
  expect(() => assertTaskUserMedia(message)).toThrow(/completed transcript/)
  expect(() => assertTaskUserMedia({ ...message, audioTranscripts: [SPOKEN, 'extra'] })).toThrow(/no matching stored recording/)
})

it('checks the actual bytes agree with the stored asset identity, not only its MIME label', async () => {
  const sessionId = session()
  const claimedId = 'd'.repeat(64)
  await chatAssetsRepo.put(claimedId, new Blob([new Uint8Array(decodeBase64(PNG))], { type: 'image/png' }), 'image/png', sessionId)
  const message = imageMessage(chatAssetRef(claimedId))
  await expect(projectTaskMedia(forMessage(message), { sessionId, userMessages: [message], supportsVisionInput: true })).rejects.toThrow(/stored content identity/)
})

it('does not complete a projection after cancellation', async () => {
  const sessionId = session()
  const controller = new AbortController()
  controller.abort(new Error('Fixture canceled'))
  const input: ChatAttachment[] = [{ type: 'image', data: PNG, mimeType: 'image/png' }]
  await expect(assertTaskMediaInput(input, { sessionId, signal: controller.signal })).rejects.toThrow('Fixture canceled')
  await expect(projectTaskMedia({ turns: [] }, { sessionId, userMessages: [], signal: controller.signal })).rejects.toThrow('Fixture canceled')
})

it.each(['image/jpeg', 'image/webp', 'image/gif'] as const)('preserves the ordinary composer image MIME and bytes for %s', async (mimeType) => {
  const sessionId = session()
  const data = await (async () => {
    if (mimeType === 'image/gif')
      return 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const renderer = canvas.getContext('2d')!
    renderer.fillStyle = '#6c91d0'
    renderer.fillRect(0, 0, 1, 1)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(image => image ? resolve(image) : reject(new Error('Fixture image could not be encoded')), mimeType)
    })
    expect(blob.type).toBe(mimeType)
    return encodeBase64(new Uint8Array(await blob.arrayBuffer()))
  })()

  const attachments: ChatAttachment[] = [{ type: 'image', data, mimeType }]
  await assertTaskMediaInput(attachments, { sessionId })
  const [saved] = (await storeChatAttachments(attachments, sessionId))!
  const message = imageMessage(saved.url!)
  const projected = await projectTaskMedia(forMessage(message), { sessionId, userMessages: [message], supportsVisionInput: true })
  expect(projected.turns[0]).toMatchObject({ content: [
    { type: 'text', text: 'Inspect the attached fixture.' },
    { type: 'image', url: `data:${mimeType};base64,${data}`, detail: 'low' },
  ] })
})
