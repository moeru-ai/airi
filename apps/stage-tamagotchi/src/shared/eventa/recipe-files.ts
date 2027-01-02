import { defineInvokeEventa } from '@moeru/eventa'

/** A recipe of one profile of this device. Two profiles can hold a recipe with the same id, for example from one backup. */
export interface RecipeOfProfile {
  profileId: string
  recipeId: string
}

/** The folder of a recipe on this computer, which the scripts of its cards write. Main creates it and gives its path. */
export const recipeFolder = defineInvokeEventa<string, RecipeOfProfile>('eventa:invoke:recipe-files:folder')
/** Writes a file into the folder of a recipe and gives its full path. */
export const recipeFileWrite = defineInvokeEventa<string, RecipeOfProfile & { name: string, bytes: ArrayBuffer }>('eventa:invoke:recipe-files:write')
/** Reads a text file from the folder of a recipe. Null when no such file exists. */
export const recipeFileRead = defineInvokeEventa<string | null, RecipeOfProfile & { name: string }>('eventa:invoke:recipe-files:read')
/** Moves the folder of a recipe to the trash. */
export const recipeFilesRemove = defineInvokeEventa<void, RecipeOfProfile>('eventa:invoke:recipe-files:remove')
/** Moves the folders of all recipes of every profile to the trash. */
export const recipeFilesRemoveAll = defineInvokeEventa<void>('eventa:invoke:recipe-files:remove-all')
