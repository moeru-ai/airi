import { defineInvokeEventa } from '@moeru/eventa'

/** The folder of a recipe on this computer, which the scripts of its cards write. Main creates it and gives its path. */
export const recipeFolder = defineInvokeEventa<string, { recipeId: string }>('eventa:invoke:recipe-files:folder')
/** Writes a file into the folder of a recipe and gives its full path. */
export const recipeFileWrite = defineInvokeEventa<string, { recipeId: string, name: string, bytes: ArrayBuffer }>('eventa:invoke:recipe-files:write')
/** Reads a text file from the folder of a recipe. */
export const recipeFileRead = defineInvokeEventa<string, { recipeId: string, name: string }>('eventa:invoke:recipe-files:read')
