# Character credential visibility

Status: accepted

## Decision and scope

Character discovery remains available to signed-in users. Provider capability
configuration remains private to the owner. Domain read methods take the viewer
identity from the authenticated route context. Discovery gives other viewers a
configuration with empty key and base URL strings. An omitted viewer gets the
same projection.

Owner reads and writes keep the existing configuration contract. Public readers
keep capability IDs and types, names, descriptions, and engagement metadata.
The required fields keep existing discovery clients compatible with an API-first
rollout. The projection keeps all stored provider settings private.

This change adds no credential endpoint, encryption scheme, or permission system.
It does not change the deployed list response shape.

## Dependencies

```mermaid
graph LR
  ChatUI[Character client] --> HTTP[Character routes]
  HTTP --> Auth[Authenticated viewer]
  HTTP --> Domain[Character service projection]
  Domain --> DB[(Character tables)]
```

## Affected files

```text
server/apps/api/src/
  routes/characters/index.ts
  routes/characters/privacy.test.ts
  services/domain/characters.ts
packages/stage-ui/src/
  services/characters.test.ts
```

## Read sequence

```mermaid
sequenceDiagram
  participant Client
  participant Route
  participant Service
  participant Database
  Client->>Route: Read character metadata
  Route->>Service: Character ID and authenticated viewer ID
  Service->>Database: Read character and relations
  Database-->>Service: Stored private configuration
  Service->>Service: Select owner configuration or empty discovery fields
  Service-->>Client: Viewer-scoped character
```

## Validation

Use two synthetic accounts through the real Hono routes and PGlite service.
Check list-all, owner list, detail, anonymous denial, and owner configuration.
Use a secret in both the key and URL to catch partial redaction. Check a mixed
discovery list through the existing client parser. Keep create, update, and delete
coverage.
