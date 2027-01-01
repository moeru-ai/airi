import { defineFieldSyncTables, defineMarketFieldSyncTables } from './field-sync-tables'

/**
 * The settings of an account. One document for each sync group of the client, one field for each setting.
 * A secret value, for example an API key or a provider connection, is a field with `secret`, sealed with the
 * envelope key of the server.
 */
export const {
  documents: accountSettings,
  fields: accountSettingFields,
} = defineFieldSyncTables('account_settings')

/** The recipes of an account. One document for each recipe. */
export const {
  documents: accountRecipes,
  fields: accountRecipeFields,
} = defineFieldSyncTables('account_recipes')

/** The saved tool cards of an account. One document for each card. */
export const {
  documents: accountToolCards,
  fields: accountToolCardFields,
} = defineFieldSyncTables('account_tool_cards')

/** The voices of an account. One document for each voice that the user got from the market. */
export const {
  documents: accountVoices,
  fields: accountVoiceFields,
} = defineMarketFieldSyncTables('account_voices')
