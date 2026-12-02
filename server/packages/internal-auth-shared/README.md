# `@proj-airi/internal-auth-shared`

Zero-trust service-to-service authentication for AIRI internal HTTP routes.

## What it does

- Signs short-lived Ed25519 JWTs bound to the HTTP method, target path, query string, and raw body SHA-256 digest.
- Verifies signatures, explicit `typ`, issuer, subject, audience, scope, request binding, and optional Redis `jti` replay protection.
- Validates Ed25519 JWK and JWKS environment variables with Valibot.
- Provides a Hono middleware for `/internal/*` routes.

## How to use it

1. Generate a key pair with `generateInternalKeyPair('auth-2026-12')`.
2. Configure the signing service with `INTERNAL_AUTH_PRIVATE_KEY` and `createInternalRequestSigner(...)`.
3. Configure the receiving service with `INTERNAL_AUTH_PUBLIC_JWKS`, `createInternalRequestVerifier(...)`, and `createInternalAuthMiddleware(...)`.

## When to use it

- Use this package on every internal HTTP route between AIRI backend services.

## When not to use it

- Do not use this package for end-user authentication or Better Auth OIDC tokens.
- Do not reuse Better Auth JWKS keys for internal service-to-service signing.
