import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import type { RecipeOfProfile } from '../../../../shared/eventa/recipe-files'

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { defineInvokeHandler } from '@moeru/eventa'
import { app, shell } from 'electron'

import * as v from 'valibot'

import { recipeFileRead, recipeFilesRemove, recipeFilesRemoveAll, recipeFileWrite, recipeFolder } from '../../../../shared/eventa/recipe-files'
import { requireMainFrameSender } from '../../../libs/electron/window-context'

const idSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256))
/** One file name. A path leaves the folder of the recipe, so it is refused. Windows also splits a path at `\`. */
const fileNameSchema = v.pipe(v.string(), v.check(name => name === basename(name) && !name.includes('\\'), 'Give one file name without a folder.'))
const folderSchema = v.strictObject({ profileId: idSchema, recipeId: idSchema })
const readSchema = v.strictObject({ ...folderSchema.entries, name: fileNameSchema })
const writeSchema = v.strictObject({ ...folderSchema.entries, name: fileNameSchema, bytes: v.instance(ArrayBuffer) })

/** The folder that holds the files of all recipes. */
const rootPath = () => join(app.getPath('userData'), 'recipe-files')

/** The path of the folder of a recipe. An id can hold `:`, which no file name on Windows takes. */
const pathOf = ({ profileId, recipeId }: RecipeOfProfile) => join(rootPath(), encodeURIComponent(profileId), encodeURIComponent(recipeId))

/** Creates the folder of a recipe and gives its path. */
async function folderOf(recipe: RecipeOfProfile) {
  const folder = pathOf(recipe)
  await mkdir(folder, { recursive: true })
  return folder
}

async function moveToTrash(folder: string) {
  if (await stat(folder).then(() => true, () => false))
    await shell.trashItem(folder)
}

/** Keeps the files that the scripts of recipe cards write. Only the Runtime window runs scripts, so only it gets them. */
export function setupRecipeFiles(context: ReturnType<typeof createContext>['context'], getRuntime: () => WebContents | undefined) {
  function requireRuntime(options: Parameters<typeof requireMainFrameSender>[0]) {
    if (requireMainFrameSender(options) !== getRuntime())
      throw new Error('Only the main window of AIRI reaches the files of recipes.')
  }

  defineInvokeHandler(context, recipeFolder, async (input, options) => {
    requireRuntime(options)
    return folderOf(v.parse(folderSchema, input))
  })
  defineInvokeHandler(context, recipeFileWrite, async (input, options) => {
    requireRuntime(options)
    const { name, bytes, ...recipe } = v.parse(writeSchema, input)
    const path = join(await folderOf(recipe), name)
    await writeFile(path, new Uint8Array(bytes))
    return path
  })
  defineInvokeHandler(context, recipeFileRead, async (input, options) => {
    requireRuntime(options)
    const { name, ...recipe } = v.parse(readSchema, input)
    return readFile(join(await folderOf(recipe), name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        return null
      throw error
    })
  })
  defineInvokeHandler(context, recipeFilesRemove, async (input, options) => {
    requireRuntime(options)
    await moveToTrash(pathOf(v.parse(folderSchema, input)))
  })
  defineInvokeHandler(context, recipeFilesRemoveAll, async (_input, options) => {
    requireRuntime(options)
    await moveToTrash(rootPath())
  })
}
