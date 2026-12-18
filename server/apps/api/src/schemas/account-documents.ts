import { defineFieldSyncTables } from './field-sync-tables'

/**
 * The settings of an account. One document for each sync group of the client, one field for each setting.
 * Secret values, for example API keys, never use these tables. They use the encrypted provider rows.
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
