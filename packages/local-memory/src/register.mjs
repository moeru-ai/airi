import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'

const root = new URL('./', import.meta.url).href

// NOTICE:
// The source entry uses Node type stripping with the repository's extensionless TypeScript imports.
// Node's ESM resolver requires explicit extensions without an application loader.
// Context is limited to this directory and the pinned Node 26 child.
// Remove the resolver when the service bundles the worker entry.
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.')) {
      for (const extension of ['.ts', '.mjs']) {
        const file = new URL(specifier + extension, context.parentURL)
        if (file.href.startsWith(root) && existsSync(file))
          return next(file.href, context)
      }
    }
    return next(specifier, context)
  },
})
