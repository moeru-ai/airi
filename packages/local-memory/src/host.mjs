// eslint-disable-next-line no-restricted-syntax -- Node loads the resolver before extensionless source imports.
import './register.mjs'

export function loadLocalMemory() {
  return import('./index')
}
