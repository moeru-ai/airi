import localeMessages from '@proj-airi/i18n/locales'

import { object, parse, safeParse, string } from 'valibot'

/** The language of the starter template when the request names no language that the server has. */
const FALLBACK_LANGUAGE = 'en'

/**
 * Raise this number when the content of the starter template changes.
 * A client keeps the revision only to tell two templates apart.
 */
const STARTER_TEMPLATE_REVISION = 1

const promptMessagesSchema = object({ base: object({ prompt: object({ prefix: string() }) }) })

/**
 * Resolves the literal interpolations of a vue-i18n message, for example `{'|'}` to `|`.
 *
 * The persona prompts use only literal interpolations. The client resolves them
 * with vue-i18n, so the server must send the same text.
 */
function resolveLiteralInterpolations(message: string) {
  return message.replace(/\{'((?:[^'\\]|\\.)*)'\}/g, (_, literal: string) => literal.replace(/\\(['\\])/g, '$1'))
}

function starterDescription(language: string) {
  const messages = Object.hasOwn(localeMessages, language)
    ? localeMessages[language as keyof typeof localeMessages]
    : localeMessages[FALLBACK_LANGUAGE]
  const parsed = safeParse(promptMessagesSchema, messages)
  // A translation can lack the text until Crowdin delivers it. The client then shows the English text too.
  const prefix = parsed.success
    ? parsed.output.base.prompt.prefix
    : parse(promptMessagesSchema, localeMessages[FALLBACK_LANGUAGE]).base.prompt.prefix
  return resolveLiteralInterpolations(prefix)
}

/**
 * Returns the starter template: the character that a device without characters
 * creates first. The client normalizes the card, so this card holds only the
 * members that differ from an empty card.
 *
 * Use when:
 * - A client creates its first character, or onboarding changes its language.
 *
 * Expects:
 * - `language` is a locale tag of `@proj-airi/i18n`, for example `zh-Hans`.
 *   Another value gives the English template.
 */
export function starterCharacterTemplate(language: string | undefined) {
  return {
    id: 'starter',
    revision: STARTER_TEMPLATE_REVISION,
    card: {
      name: 'Iru',
      version: '1.0.0',
      description: starterDescription(language ?? FALLBACK_LANGUAGE),
      extensions: {
        airi: {
          // Every client bundles this Display Model, so the template can name it.
          defaultAvatarModelId: 'default-live2d-avatar-model',
          avatarModels: [{
            id: 'default-live2d-avatar-model',
            displayModelId: 'preset-live2d-1',
            type: 'live2d',
            config: {
              controls: {
                disabledExpressions: [],
                disabledMotions: [],
              },
            },
          }],
          modules: {
            consciousness: { provider: '', model: '' },
            speech: { provider: '', model: '', voice_id: '' },
            vision: { provider: '', model: '' },
          },
          agents: {},
        },
      },
    },
  }
}
