import type { InferOutput } from 'valibot'

import { Buffer } from 'node:buffer'
import { env, exit } from 'node:process'

import { useLogger } from '@guiiai/logg'
import { InternalPrivateKeyEnvSchema } from '@proj-airi/backend-shared/internal-auth'
import { injeca } from 'injeca'
import { array, check, integer, intersect, maxValue, minValue, nonEmpty, object, optional, parse, picklist, pipe, string, transform, url } from 'valibot'

import { S3EnvironmentSchema } from '../services/adapters/s3-config'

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

// Comma-separated `bundleId` or `bundleId:appAppleId`. Production needs an id on every entry.
const AppleIapAppsSchema = pipe(
  string(),
  transform(raw => raw.split(',').map(entry => entry.trim()).filter(Boolean)),
  transform(entries => entries.map((entry) => {
    const separator = entry.lastIndexOf(':')
    if (separator === -1)
      return { bundleId: entry }
    return {
      bundleId: entry.slice(0, separator),
      appAppleId: Number(entry.slice(separator + 1)),
    }
  })),
  check(
    apps => new Set(apps.map(app => app.bundleId)).size === apps.length,
    'APPLE_IAP_APPS bundle ids must be unique',
  ),
)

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

function optionalNumberFromString(defaultValue: number, envKey: string, minimum: number, maximum: number) {
  return optional(
    pipe(
      string(),
      nonEmpty(`${envKey} must not be empty`),
      transform(input => Number(input)),
      minValue(minimum, `${envKey} must be at least ${minimum}`),
      maxValue(maximum, `${envKey} must be at most ${maximum}`),
    ),
    String(defaultValue),
  )
}

const EnvSchema = intersect([S3EnvironmentSchema, object({
  // Comma-separated exact origins (e.g. Capacitor dev server `https://10.x:5273`).
  // Prefer this over broad private-IP regex heuristics in production-like configs.
  ADDITIONAL_TRUSTED_ORIGINS: optional(
    AdditionalTrustedOriginsSchema,
    '',
  ),
  API_SERVER_URL: optional(string(), 'http://localhost:3000'),

  // Apple In-App Purchase (StoreKit 2). Empty or unset keeps the routes
  // mounted and returns 503 APPLE_IAP_DISABLED.
  APPLE_IAP_APPS: optional(AppleIapAppsSchema, ''),
  APPLE_IAP_ENV: optional(picklist(['sandbox', 'production', 'xcode']), 'sandbox'),
  // Exact internal IDs of dedicated accounts that can receive Sandbox Flux.
  APPLE_IAP_SANDBOX_USER_IDS: optional(pipe(
    string(),
    transform(raw => [...new Set(raw.split(',').map(id => id.trim()).filter(Boolean))]),
  ), ''),

  AUTH_SERVER_INTERNAL_URL: optional(string()),
  AUTH_SERVER_URL: optional(string(), 'http://localhost:3000'),
  // Composio hosted personal assistant integration. When unset, /api/v1/composio
  // stays mounted: /status reports { available: false } and proxy routes return
  // 503 COMPOSIO_DISABLED.
  COMPOSIO_API_KEY: optional(string()),
  COMPOSIO_BASE_URL: optional(pipe(string(), url('COMPOSIO_BASE_URL must be a valid URL'))),
  DATABASE_URL: pipe(string(), nonEmpty('DATABASE_URL is required')),

  DB_POOL_CONNECTION_TIMEOUT_MS: optionalIntegerFromString(5000, 'DB_POOL_CONNECTION_TIMEOUT_MS', 1),

  DB_POOL_IDLE_TIMEOUT_MS: optionalIntegerFromString(30000, 'DB_POOL_IDLE_TIMEOUT_MS', 1),

  DB_POOL_KEEPALIVE_INITIAL_DELAY_MS: optionalIntegerFromString(10000, 'DB_POOL_KEEPALIVE_INITIAL_DELAY_MS', 1),
  // Database pool
  DB_POOL_MAX: optionalIntegerFromString(20, 'DB_POOL_MAX', 1),

  HOST: optional(string(), '0.0.0.0'),
  // Ed25519 private key used by Resource API to sign internal requests to Auth
  // (`GET /internal/auth/session` and `POST /internal/auth/delete-account`).
  // Required so a deploy without internal keys fails at boot.
  INTERNAL_AUTH_PRIVATE_KEY: InternalPrivateKeyEnvSchema,
  // Envelope-encryption master key for in-process LLM/TTS router (KTD-5).
  // Stored as base64-encoded 32 random bytes. Validator decodes + asserts the
  // 32-byte length at parse time so a misconfigured key fails the deploy
  // rather than passing readiness and breaking on first router request.
  // Required: the router has no fallback path, so an unset master key means
  // chat completions cannot serve at all.
  LLM_ROUTER_MASTER_KEY: pipe(
    string(),
    nonEmpty('LLM_ROUTER_MASTER_KEY is required'),
    transform(b64 => Buffer.from(b64, 'base64')),
    check(buf => buf.length === 32, 'LLM_ROUTER_MASTER_KEY must decode to exactly 32 bytes (base64-encoded 32-byte random)'),
  ),
  // Optional second master key used only during rotation: encrypts under
  // LLM_ROUTER_MASTER_KEY (new), retries decrypt against LLM_ROUTER_MASTER_KEY_PREVIOUS
  // (old). Drop after re-encrypting every stored ciphertext.
  LLM_ROUTER_MASTER_KEY_PREVIOUS: optional(pipe(
    string(),
    nonEmpty('LLM_ROUTER_MASTER_KEY_PREVIOUS must not be empty when set'),
    transform(b64 => Buffer.from(b64, 'base64')),
    check(buf => buf.length === 32, 'LLM_ROUTER_MASTER_KEY_PREVIOUS must decode to exactly 32 bytes when set'),
  )),
  OTEL_DEBUG: optional(string()),

  OTEL_EXPORTER_OTLP_ENDPOINT: optional(string()),
  OTEL_EXPORTER_OTLP_HEADERS: optional(string()),

  // LLM/TTS gateway is fully internalised by the in-process router; provider
  // baseURLs live per-upstream inside LLM_ROUTER_CONFIG, and the default chat /
  // tts model aliases moved to configKV (DEFAULT_CHAT_MODEL / DEFAULT_TTS_MODEL)
  // so they're hot-swappable via Pub/Sub invalidation. No env entries needed
  // here.

  OTEL_SERVICE_NAME: optional(string(), 'server'),
  // OpenTelemetry
  OTEL_SERVICE_NAMESPACE: optional(string(), 'airi'),

  OTEL_TRACES_SAMPLING_RATIO: optionalNumberFromString(1, 'OTEL_TRACES_SAMPLING_RATIO', 0, 1),
  PORT: optionalIntegerFromString(3000, 'PORT', 1),
  OPENPANEL_API_URL: optional(string()),
  OPENPANEL_CLIENT_ID: optional(string()),
  OPENPANEL_CLIENT_SECRET: optional(string()),
  POSTHOG_API_HOST: optional(string(), 'https://t.airi.build'),
  // Server product events. Absent disables forwarding to PostHog.
  POSTHOG_PROJECT_KEY: optional(string()),
  // Set automatically by Railway for each replica. Used as a stable Redis Stream consumer name.
  RAILWAY_REPLICA_ID: optional(string()),
  REDIS_URL: pipe(string(), nonEmpty('REDIS_URL is required')),
  STRIPE_SECRET_KEY: optional(string()),

  STRIPE_WEBHOOK_SECRET: optional(string()),
  // RevenueCat webhooks. Either the dashboard authorization header value or
  // the HMAC signing secret verifies the sender. Routes stay mounted and
  // return 503 when both are unset.
  REVENUECAT_WEBHOOK_AUTH: optional(string()),
  REVENUECAT_WEBHOOK_SECRET: optional(string()),
  // RevenueCat REST API v2 secret key and project id, for the reads of a customer's
  // subscriptions. A v1 key does not work. A subscription webhook returns 503 when
  // one of them is unset, so RevenueCat sends the event again.
  REVENUECAT_V2_API_KEY: optional(string()),
  REVENUECAT_PROJECT_ID: optional(string()),
  // The store environment whose RevenueCat subscriptions this deployment grants. A dev deployment
  // that sells with the sandbox Web Billing key sets `sandbox`.
  REVENUECAT_ENVIRONMENT: optional(picklist(['production', 'sandbox']), 'production'),
  // Exact internal IDs of dedicated accounts whose sandbox subscriptions a production deployment grants.
  REVENUECAT_SANDBOX_USER_IDS: optional(pipe(
    string(),
    transform(raw => [...new Set(raw.split(',').map(id => id.trim()).filter(Boolean))]),
  ), ''),
  // Testing-only bearer token bypass. Keep unset in production. When set,
  // Authorization: Bearer $TEST_AUTH_TOKEN resolves to the virtual user below
  // through resolveRequestAuth without creating an Auth session row.
  TEST_AUTH_TOKEN: optional(string(), ''),
  TEST_AUTH_USER_EMAIL: optional(pipe(string(), nonEmpty('TEST_AUTH_USER_EMAIL must not be empty when set')), 'test@example.com'),
  TEST_AUTH_USER_ID: optional(pipe(string(), nonEmpty('TEST_AUTH_USER_ID must not be empty when set')), 'test-user'),
  TEST_AUTH_USER_NAME: optional(pipe(string(), nonEmpty('TEST_AUTH_USER_NAME must not be empty when set')), 'Test User'),
  // Canonical user-facing web app origin. Used as the Stripe redirect base
  // (success_url / cancel_url / portal return_url) when a request has no trusted
  // browser origin — notably the Electron desktop renderer, which loads from
  // file:// and sends no usable web origin. Web/mobile requests keep returning to
  // their own origin; only origin-less clients fall back to this.
  WEB_APP_URL: optional(string(), 'https://airi.moeru.ai'),
})])

export type Env = InferOutput<typeof EnvSchema>

export function parseEnv(inputEnv: Record<string, string> | typeof env): Env {
  try {
    return parse(EnvSchema, inputEnv)
  }
  catch (err) {
    useLogger().withError(err).error('Invalid environment variables')
    exit(1)
  }
}

export const parsedEnv = injeca.provide('env', () => parseEnv(env))
