import localeMessages from '@proj-airi/i18n/locales'

import { Hono } from 'hono'
import { object, parse, string } from 'valibot'
import { describe, expect, it } from 'vitest'

import { createCharacterTemplateRoutes } from '.'

const promptMessagesSchema = object({ base: object({ prompt: object({ prefix: string() }) }) })

/** The persona prompt of a language, as the locale files hold it. */
function promptPrefixOf(language: keyof typeof localeMessages) {
  return parse(promptMessagesSchema, localeMessages[language]).base.prompt.prefix
}

function createTestApp() {
  return new Hono().route('/api/v1/character-templates', createCharacterTemplateRoutes())
}

async function fetchStarter(query = '') {
  const response = await createTestApp().request(`/api/v1/character-templates/starter${query}`)
  expect(response.status).toBe(200)
  return await response.json() as { id: string, revision: number, card: { name: string, description: string } }
}

describe('character template routes', () => {
  it('returns the starter template without a signed-in user', async () => {
    const template = await fetchStarter('?language=en')

    expect(template).toMatchObject({ id: 'starter', revision: 1, card: { name: 'Iru', version: '1.0.0' } })
    expect(template.card.description).toBe(promptPrefixOf('en'))
  })

  it('answers in the requested language', async () => {
    const template = await fetchStarter('?language=zh-Hans')

    expect(template.card.description).toBe(promptPrefixOf('zh-Hans'))
  })

  it('answers in English for a language that the server does not have', async () => {
    const english = await fetchStarter('?language=en')

    await expect(fetchStarter('?language=tlh')).resolves.toEqual(english)
    await expect(fetchStarter()).resolves.toEqual(english)
  })

  it('resolves the literal interpolations of the prompt, as the client does', async () => {
    const template = await fetchStarter('?language=ja')

    expect(template.card.description).not.toContain('{\'')
    expect(template.card.description).toContain('<|ACT {"emotion":"surprised"}|>')
  })
})
