# Account usernames

Status: accepted. The owner asked on 2027-01-02 why accounts have no handle such as `@name`. The rules below follow the brief of that request.

## Context

An account had a display name and an email address, but no public handle. The market identified an author only by the user id. A handle gives each account one short public name that a page address can use, for example `/@name` on the market.

## Decision

1. The username plugin of Better Auth owns the handle. We do not write our own field, check, or route for it.
   - The plugin adds `user.username` with a unique index.
   - It lower-cases every handle before it stores or compares one, so `Name` and `name` are one handle.
   - It checks the value on `POST /update-user` and answers `POST /is-username-available`.
   - `/sign-in/username` is disabled. The handle is a public name, not a sign-in method.
   - `displayUsername` is off. The display name stays in `user.name`.
2. A handle has 3 to 20 characters: lower-case letters, digits, and single underscores. It starts and ends with a letter or a digit.
3. Reserved words cannot be a handle, or one part of a handle between underscores, for example `airi` and `airi_official`. The list names the team, staff roles, and paths of the AIRI sites. It is `RESERVED_USERNAME_WORDS` in `server/apps/auth/src/plugins/username-policy.ts`.
4. The `username-policy` plugin adds the AIRI rules. It runs after the username plugin.
   - A user can change the handle once every `USERNAME_CHANGE_INTERVAL_DAYS` (default 30). The first handle has no wait. `user.username_updated_at` records the last change.
   - Each change writes the old handle to `user_username_history` with `held_until = now + USERNAME_HOLD_DAYS` (default 90).
   - Before `held_until`, only its user can take the old handle again. `/is-username-available` answers `false` to everyone else.
   - A handle cannot be removed. A user can only change it.
5. Readers resolve a handle `h` in this order:
   1. the user whose `username` is `h`,
   2. the user of the `user_username_history` row of `h`, even after `held_until`. The reader redirects to the current handle of that user.
6. Existing users have no handle. The account page offers one, from the part of the email address before `@` or from the display name. Nothing sets a handle without the user.
7. The account page shows the form behind the `account-username` Cloud flag, off by default. The server routes need no flag, because the Auth service checks every write.

Go Cloud reads the same tables for the market pages. It mirrors them in Ent and never writes them.

## Scope

- Auth service: the two plugins, the two settings, and the tests.
- Shared schema and migration `0048_account_username`.
- Stage settings: the username form in Settings, Account, and the feature flag.

## Non-goals

- Signing in with a handle.
- Mentions of a handle in chats.
- Admin tools to rename or free a handle. An operator can add them through the Admin API later.
- The market pages. They live in the private market site and Go Cloud.

## Module dependency graph

```mermaid
graph LR
  StageSettings[stage-pages: username-form] --> AuthClient[stage-ui: authClient + usernameClient]
  AuthClient --> AuthService[auth: Better Auth]
  AuthService --> UsernamePlugin[better-auth: username]
  AuthService --> Policy[auth: username-policy]
  UsernamePlugin --> UserTable[(user.username)]
  Policy --> History[(user_username_history)]
  Cloud[Go Cloud market reads] --> UserTable
  Cloud --> History
```

## Affected files

```text
server/
  apps/api/drizzle/0048_account_username.sql
  apps/auth/src/auth.ts
  apps/auth/src/env.ts
  apps/auth/src/plugins/username-policy.ts
  apps/auth/src/tests/username-policy.test.ts
  packages/auth-shared/src/schema.ts
packages/
  stage-ui/src/libs/auth-client.ts
  stage-ui/src/libs/feature-flags.ts
  stage-pages/src/pages/settings/account/account-settings-page.vue
  stage-pages/src/pages/settings/account/components/username-form.vue
  stage-pages/src/pages/settings/account/username.ts
  i18n/src/locales/{en,zh-Hans}/settings.yaml
```

## Sequence

```mermaid
sequenceDiagram
  participant App as Settings, Account
  participant Auth as Auth service
  participant DB as PostgreSQL
  App->>Auth: POST /is-username-available { username }
  Auth->>DB: user.username, user_username_history
  Auth-->>App: { available }
  App->>Auth: POST /update-user { username }
  Auth->>Auth: username plugin checks length, characters, reserved words, uniqueness
  Auth->>Auth: username-policy checks the interval and the hold
  Auth->>DB: upsert the old handle into user_username_history
  Auth->>DB: update user.username, user.username_updated_at
  Auth-->>App: 200
  App->>Auth: GET /get-session
  Auth-->>App: user with username
```

## Test plan

- `server/apps/auth/src/tests/username-policy.test.ts`: the characters, the reserved words, a taken handle in another case, removal, the interval, the hold, taking back an own handle, and the disabled sign-in route. It runs Better Auth on PGlite.
- `packages/stage-pages/src/pages/settings/account/username.test.ts`: the suggestion and the session reader.
- After the deploy: a test account sets a handle, a second account gets "taken" for it, a reserved handle is rejected, and the market page `/@handle` opens.
