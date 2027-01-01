import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { defineInvokeHandler } from '@moeru/eventa'
import { app } from 'electron'

import * as v from 'valibot'

import { recipeFileRead, recipeFileWrite, recipeFolder } from '../../../../shared/eventa/recipe-files'
import { requireMainFrameSender } from '../../../libs/electron/window-context'

const recipeIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256))
/** One file name. A path leaves the folder of the recipe, so it is refused. Windows also splits a path at `\`. */
const fileNameSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(255), v.check(name => name === basename(name) && !name.includes('\\') && name !== '.' && name !== '..', 'Give one file name without a folder.'))
const folderSchema = v.strictObject({ recipeId: recipeIdSchema })
const readSchema = v.strictObject({ recipeId: recipeIdSchema, name: fileNameSchema })
const writeSchema = v.strictObject({ recipeId: recipeIdSchema, name: fileNameSchema, bytes: v.instance(ArrayBuffer) })

/** Creates the folder of a recipe and gives its path. An id can hold `:`, which no file name on Windows takes. */
async function folderOf(recipeId: string) {
  const folder = join(app.getPath('userData'), 'recipe-files', encodeURIComponent(recipeId))
  await mkdir(folder, { recursive: true })
  return folder
}

/** Keeps the files that the scripts of recipe cards write. Only the Runtime window runs scripts, so only it gets them. */
export function setupRecipeFiles(context: ReturnType<typeof createContext>['context'], getRuntime: () => WebContents | undefined) {
  function requireRuntime(options: Parameters<typeof requireMainFrameSender>[0]) {
    if (requireMainFrameSender(options) !== getRuntime())
      throw new Error('Only the main window of AIRI reaches the files of recipes.')
  }

  defineInvokeHandler(context, recipeFolder, async (input, options) => {
    requireRuntime(options)
    return folderOf(v.parse(folderSchema, input).recipeId)
  })
  defineInvokeHandler(context, recipeFileWrite, async (input, options) => {
    requireRuntime(options)
    const { recipeId, name, bytes } = v.parse(writeSchema, input)
    const path = join(await folderOf(recipeId), name)
    await writeFile(path, new Uint8Array(bytes))
    return path
  })
  defineInvokeHandler(context, recipeFileRead, async (input, options) => {
    requireRuntime(options)
    const { recipeId, name } = v.parse(readSchema, input)
    return readFile(join(await folderOf(recipeId), name), 'utf8')
  })
}
