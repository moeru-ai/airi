import type { InferOutput } from 'valibot'

import { exit } from 'node:process'

import { useLogger } from '@guiiai/logg'
import { InternalPublicJwksEnvSchema } from '@proj-airi/backend-shared/internal-auth'
import { array, integer, minValue, nonEmpty, object, optional, parse, picklist, pipe, string, transform, url } from 'valibot'

import { GoogleNativeClientIdsSchema } from './google-client-ids'

function optionalIntegerFromString(defaultValue: number, envKey: string, minimum: number) {
  return optional(
    pipe(
      string(),
      nonEmpty(`${envKey} must not be empty`),
      transform(input => Number(input)),
      integer(`${envKey} must be an integer`),
      minValue(minimum, `${envKey} must be at least ${minimum}`),
    ),
    String(defaultValue),
  )
}

const AdditionalTrustedOriginsSchema = pipe(
  string(),
  transform(raw => raw.split(',').map(origin => origin.trim()).filter(Boolean)),
  array(pipe(
    string(),
    url('ADDITIONAL_TRUSTED_ORIGINS entries must be valid URLs'),
    transform(origin => new URL(origin).origin),
  )),
  transform(origins => [...new Set(origins)]),
)

const RedirectUrisSchema = pipe(
  string(),
  transform(raw => raw.split(',').map(uri => uri.trim()).filter(Boolean)),
  array(pipe(string(), url('AUTH_MARKET_REDIRECT_URIS entries must be valid URLs'))),
  transform(uris => [...new Set(uris)]),
)

const AuthEnvSchema = object({
  HOST: optional(string(), '0.0.0.0'),
  PORT: optionalIntegerFromString(3000, 'PORT', 1),
  PUBLIC_URL: optional(string(), 'http://localhost:3000'),
  RATE_LIMIT_TRUSTED_PROXY: optional(picklist(['railway'])),
  AUTH_UI_URL: optional(string(), 'https://accounts.airi.build/ui'),
  ADDITIONAL_TRUSTED_ORIGINS: optional(AdditionalTrustedOriginsSchema, ''),
  /** Sign-in callbacks of the market site. Empty leaves the market client out. */
  AUTH_MARKET_REDIRECT_URIS: optional(RedirectUrisSchema, ''),
  DATABASE_URL: pipe(string(), nonEmpty('DATABASE_URL is required')),
  REDIS_URL: pipe(string(), nonEmpty('REDIS_URL is required')),
  BETTER_AUTH_SECRET: pipe(string(), nonEmpty('BETTER_AUTH_SECRET is required')),
  INTERNAL_AUTH_PUBLIC_JWKS: InternalPublicJwksEnvSchema,
  AUTH_GOOGLE_CLIENT_ID: pipe(string(), nonEmpty('AUTH_GOOGLE_CLIENT_ID is required')),
  AUTH_GOOGLE_NATIVE_CLIENT_IDS: optional(GoogleNativeClientIdsSchema),
  AUTH_GOOGLE_CLIENT_SECRET: pipe(string(), nonEmpty('AUTH_GOOGLE_CLIENT_SECRET is required')),
  AUTH_GITHUB_CLIENT_ID: pipe(string(), nonEmpty('AUTH_GITHUB_CLIENT_ID is required')),
  AUTH_GITHUB_CLIENT_SECRET: pipe(string(), nonEmpty('AUTH_GITHUB_CLIENT_SECRET is required')),
  STEAM_PUBLISHER_KEY: optional(string(), ''),
  AUTH_APPLE_CLIENT_ID: optional(string(), ''),
  AUTH_APPLE_APP_BUNDLE_IDENTIFIERS: optional(
    pipe(
      string(),
      transform(raw => [...new Set(
        raw
          .split(',')
          .map(bundleIdentifier => bundleIdentifier.trim())
          .filter(Boolean),
      )]),
    ),
    '',
  ),
  AUTH_APPLE_TEAM_ID: optional(string(), ''),
  AUTH_APPLE_KEY_ID: optional(string(), ''),
  AUTH_APPLE_PRIVATE_KEY_PEM: optional(
    pipe(
      string(),
      // Deployment dashboards commonly store multiline secrets with escaped
      // newlines. jose's PKCS8 importer requires the original PEM layout.
      transform(raw => raw.replaceAll(String.raw`\n`, '\n')),
    ),
    '',
  ),
  RESEND_API_KEY: optional(string(), ''),
  RESEND_FROM_EMAIL: optional(string(), 'noreply@airi.moeru.ai'),
  RESEND_FROM_NAME: optional(string(), 'Project AIRI'),
  // How often a user can change the handle, and how long an old handle stays with its user.
  USERNAME_CHANGE_INTERVAL_DAYS: optionalIntegerFromString(30, 'USERNAME_CHANGE_INTERVAL_DAYS', 0),
  USERNAME_HOLD_DAYS: optionalIntegerFromString(90, 'USERNAME_HOLD_DAYS', 0),
  DB_POOL_MAX: optionalIntegerFromString(20, 'DB_POOL_MAX', 1),
  DB_POOL_IDLE_TIMEOUT_MS: optionalIntegerFromString(30000, 'DB_POOL_IDLE_TIMEOUT_MS', 1),
  DB_POOL_CONNECTION_TIMEOUT_MS: optionalIntegerFromString(5000, 'DB_POOL_CONNECTION_TIMEOUT_MS', 1),
  DB_POOL_KEEPALIVE_INITIAL_DELAY_MS: optionalIntegerFromString(10000, 'DB_POOL_KEEPALIVE_INITIAL_DELAY_MS', 1),
  OTEL_SERVICE_NAME: optional(string(), 'auth-server'),
  OTEL_EXPORTER_OTLP_ENDPOINT: optional(string()),
})

/** Environment owned exclusively by the standalone Auth process. */
export type AuthEnv = InferOutput<typeof AuthEnvSchema>

/** Parses only Auth-owned configuration; business-only secrets are ignored. */
export function parseAuthEnv(inputEnv: Record<string, string> | NodeJS.ProcessEnv): AuthEnv {
  try {
    return parse(AuthEnvSchema, inputEnv)
  }
  catch (err) {
    useLogger().withError(err).error('Invalid auth environment variables')
    exit(1)
  }
}
