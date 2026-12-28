import process from 'node:process'

// eslint-disable-next-line no-restricted-syntax -- Node loads the resolver before extensionless source imports.
import './register.mjs'

void import('./worker').catch(() => process.exit(2))
