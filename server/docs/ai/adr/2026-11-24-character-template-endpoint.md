# Starter character template endpoint

Status: accepted

## Context

A device without characters creates its first character from a starter template. The client design is in `docs/ai/adr/2026-11-24-starter-character-template.md`. The server delivers the template, so a later deployment can change it without a client release.

## Decision

- `GET /api/v1/character-templates/starter` returns the starter template. It needs no sign-in, because a device creates its first character before the user signs in.
- The optional query `language` is a locale tag of `@proj-airi/i18n`, for example `zh-Hans`. An unknown or missing language gives the English template.
- The response is the resource itself: `{ id: 'starter', revision, card }`. `card` holds the members of a character card that differ from an empty card. The client normalizes it.
- The description is `base.prompt.prefix` of `@proj-airi/i18n`. The client resolves vue-i18n literal interpolations such as `{'|'}`, so the server resolves them too.
- The response has `Cache-Control: public, max-age=3600`. The template changes only with a deployment.
- The API depends on `@proj-airi/i18n`. The Dockerfile copies and builds that package.

## Scope

- `server/apps/api/src/routes/character-templates/`
- `server/apps/api/src/services/domain/character-templates.ts`
- `server/apps/api/src/app.ts`, `package.json`, `Dockerfile`

Non-goals:

- Templates in the database, an admin tool, or a template catalog.
- The `characters` catalog routes. No client uses them, and this change does not touch them.
- A record of which accounts have a starter card.

## Module dependency graph

```mermaid
flowchart LR
  App[app.ts] --> Route[routes/character-templates]
  Route --> Service[services/domain/character-templates]
  Service --> I18n["@proj-airi/i18n/locales"]
```

## Affected files

```text
server/apps/api/
  Dockerfile
  package.json
  src/app.ts
  src/routes/character-templates/index.ts
  src/routes/character-templates/route.test.ts
  src/services/domain/character-templates.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant Route as character-templates route
  participant Service as starterCharacterTemplate
  Client->>Route: GET /api/v1/character-templates/starter?language=ja
  Route->>Service: starterCharacterTemplate('ja')
  Service->>Service: read base.prompt.prefix of ja, resolve literals
  Service-->>Route: { id, revision, card }
  Route-->>Client: 200, Cache-Control: public, max-age=3600
```

## Test plan

- `route.test.ts`: no sign-in needed, the requested language, the English fallback for an unknown or missing language, and resolved literal interpolations.
