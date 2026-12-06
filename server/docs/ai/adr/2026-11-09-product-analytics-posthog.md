# Product analytics on PostHog

Status: accepted

## Context

moeru-ai/airi #2480 moved product analytics from PostHog Cloud to a self-hosted OpenPanel project in 2026-09. The main reason was the PostHog bill.

OpenPanel does not have several functions that AIRI needs, for example feature flags, experiments, native identity merging, and SQL queries. The self-hosted stack also needs operation work: backups, snapshots, and image upgrades.

The old PostHog bill came mostly from the configuration, not from the business events:

- Autocapture sent clicks, form changes, and page leaves.
- The docs site sent anonymous traffic into the same project.
- The API sent one `$ai_generation` event for each model call.

To migrate safely, AIRI first ran OpenPanel and PostHog in parallel and compared both data sets. On 2026-12-06 the alignment audit confirmed parity across web, desktop, mobile (after unblocking Capacitor origins on `t.airi.build`), and server funnel anchors, and all downstream consumers (`proj-airi/backend` `admininsights`, `proj-airi/ops-daily-report`, and `proj-airi/admin-dashboard`) migrated to PostHog.

## Decision

All clients and the API send product events to PostHog only. OpenPanel dual-write adapters, dependencies (`@openpanel/web`, `@openpanel/sdk`), identity headers, and server environment variables are removed.

### Clients

`packages/stage-ui/src/libs/product-signals/providers.ts` loads the PostHog adapter:

- A content blocker can reject the provider module; callers degrade to a no-op.
- The adapter returns PostHog identity headers (`x-posthog-distinct-id`, `x-posthog-session-id`). `auth-fetch` sends them to the API origin only.

The auth UI (`apps/ui-server-auth/src/modules/analytics-adapters/index.ts`) loads only its PostHog adapter as well.

The PostHog project settings decide which PostHog capture products run, for example autocapture, exception capture, web vitals, heatmaps, and session replay. posthog-js reads them from the remote config. `packages/stage-shared/src/analytics/posthog.ts` therefore does not set these switches. It sets only these options:

| Option | Value | Why |
| --- | --- | --- |
| `api_host` | `https://t.airi.build` | The proxy host. Content blockers block the PostHog host names. |
| `defaults` | `2025-05-24` | Route views use `history_change`. |
| `person_profiles` | `identified_only` | Anonymous events cost less than identified events. |
| `capture_pageleave` | `false` | No report reads page leaves. No project setting controls them, so this is the one capture switch in the client. |
| `session_recording` | `maskAllInputs`, `maskTextSelector: '*'` | Chat messages are page text. A replay never records text, even when the project turns replay on. |
| `before_send` | `stripPosthogUrlQueries` | Removes query strings and fragments from URL properties, so OAuth codes never enter PostHog. |

A project setting cannot turn off the two privacy rules, because client options win over the remote config.

The stage adapter adds two options for the installed apps:

- `before_send` also runs `reportAppLocation` on the desktop and mobile apps. A desktop page is a `file:` URL, and `$pathname` is a directory of the user's computer. Every `$` URL, pathname, and host property is reported under the app origin of `stage-shared/analytics/app-origins.ts`.
- The desktop app uses hash routes, so `capture_pageview` also follows the hash there.

On 2026-11-15 the project settings turned off exception capture, web vitals, performance capture, and heatmaps. Autocapture and session replay were already off. Sentry receives the error reports.

### Product events

Each sent message is one `message_round` or one `message_round_failed`. `message_round` carries `provider_type` and `provider_name`, so `message_sent` is removed. These events are also removed, because they add volume and no product decision:

- `voice_input_started` and `stt_succeeded`. A voice round is a `message_round` with `trigger_method: voice`. `stt_failed` stays.
- `provider_card_clicked`. `provider_configured` replaces it. It is sent once, when a provider first passes its settings check.
- `chat_session_deleted`. It duplicated `conversation_deleted`.
- The `expand_controls` and `collapse_controls` controls island actions.

The stage PostHog adapter enforces consent and identity isolation:

- The app consent setting wins over the consent that PostHog stores.
- Logout and a consent change start a new device identity with `reset(true)`. `reset` also clears the stored consent and the super properties, so the adapter sets them again.
- An event before a navigation uses `sendBeacon`.

PostHog stores the device id in local storage and a cookie, so anonymous visitors persist across tabs and merge into the signed-in person on `$identify`.

### API

`services/adapters/product-analytics.ts` owns the sink contract (`ProductCaptureInput`, `ProductAnalyticsSink`), and `app.ts` wires `posthogSink` directly into `createProductEventService`. Confirmed server funnel and retention anchors (`signup_completed`, `account_deleted`, `checkout_created`, `payment_completed`, `subscription_cancelled`, `daily_checkin_completed`) are delivered to PostHog when `POSTHOG_PROJECT_KEY` is configured (`POSTHOG_API_HOST` defaults to `https://t.airi.build`).

A checkout carries the browser PostHog identity in its request headers:

| Provider | Headers | Stripe metadata | Product event metadata |
| --- | --- | --- | --- |
| PostHog | `x-posthog-distinct-id`, `x-posthog-session-id` | `posthogDistinctId`, `posthogSessionId` | `posthog_distinct_id`, `posthog_session_id` |

`services/adapters/posthog.ts` sends each fact with `posthog-node`:

- Each fact uses `captureImmediate`. It has one attempt and a timeout of five seconds, because the signup hook waits for it.
- When the browser distinct id is not the user id, the adapter first sends `$identify` with `$anon_distinct_id`. This merges the anonymous visit into the user.
- A source event id gives a stable UUID v5 for each event, so a repeated delivery has the same uuid.

The billing transaction still suppresses replayed payment webhooks. The domain service rejects metadata keys that start with `$`, and the other reserved keys.

### Module dependency graph

```mermaid
flowchart LR
  sharedPosthog[stage-shared analytics/posthog] --> stagePosthog[stage-ui product-signals/posthog]
  stagePosthog --> providers[stage-ui product-signals/providers]
  apps[stage-web, stage-tamagotchi, stage-pocket, kirie] --> providers
  apps --> client[stage-ui product-signals/client]
  authFetch[stage-ui auth-fetch] --> client
  sharedPosthog --> authPosthog[ui-server-auth analytics-adapters/posthog]
  authPosthog --> authProviders[ui-server-auth analytics-adapters/index]
  checkout[stripe checkout] --> productEvents[domain product-events]
  webhook[stripe webhook] --> productEvents
  internalAuth[internal-auth signup hook] --> productEvents
  productEvents --> sinkContract[adapters/product-analytics]
  sinkContract --> posthogSink[adapters/posthog]
```

### Affected files

```text
packages/stage-shared/src/analytics/posthog.ts
packages/stage-shared/src/analytics/app-origins.ts
packages/stage-ui/src/libs/product-signals/utils/reported-location.ts
packages/stage-ui/src/libs/product-signals/posthog.ts
packages/stage-ui/src/libs/product-signals/providers.ts           (PostHog-only loader)
packages/stage-ui/src/libs/product-signals/client.ts              (identity headers)
packages/stage-ui/src/libs/auth-fetch.ts
apps/ui-server-auth/src/modules/analytics-adapters/{index,posthog}.ts
apps/{stage-web,stage-tamagotchi,stage-pocket,stage-tamagotchi-kirie}/.../main.ts
apps/{stage-web,ui-server-auth}/vite.config.ts                    (neutral chunk names)
server/apps/api/src/services/adapters/product-analytics.ts        (PostHog sink contract)
server/apps/api/src/services/adapters/posthog.ts
server/apps/api/src/services/domain/product-events.ts
server/apps/api/src/routes/stripe/operations/{checkout,webhook}.ts
server/apps/api/src/libs/env.ts                                   (OpenPanel env removed)
server/apps/api/src/app.ts                                        (direct PostHog sink wiring)
```

### Checkout attribution sequence

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant S as Stripe
  participant P as PostHog
  B->>P: checkout_started (distinct id D, sendBeacon)
  B->>A: POST checkout (x-posthog-distinct-id: D, x-posthog-session-id: S1)
  A->>S: Create Checkout Session (metadata posthogDistinctId, posthogSessionId)
  A->>P: checkout_created (distinct id = user id)
  S->>A: checkout.session.completed webhook
  A->>A: Billing transaction credits Flux once
  A->>P: $identify (user id, $anon_distinct_id: D)
  A->>P: payment_completed (user id, uuid from the session id)
```

## Scope and non-goals

- Out of scope: decommissioning the self-hosted OpenPanel server or archiving its historical data. That is handled separately after the transition window.
- Out of scope: the PostHog project settings and billing limits. The PostHog project owner keeps them.
- Out of scope: per-generation events. Generation data stays in `llm_request_log`.
- Out of scope: the docs site (`moeru-ai/airi-docs`), which uses its own separate PostHog project.

## Test plan

- `packages/stage-shared/src/analytics/posthog.test.ts`: URL properties and person properties lose their queries and fragments.
- `packages/stage-ui/src/libs/product-signals/posthog.browser.test.ts`: with the real SDK, consent drops events, logout gives a new device id, super properties stay after a reset, and no `$opt_in` event is sent.
- `packages/stage-ui/src/libs/product-signals/utils/reported-location.test.ts`: no app page property keeps a local directory, and product properties do not change.
- `packages/stage-ui/src/libs/product-signals/events/chat/runtime.test.ts`, `stores/chat.contract.test.ts`: `message_round` carries the provider and the round correlation, and no `message_sent` hook exists.
- `packages/stage-ui/src/libs/product-signals/providers.browser.test.ts`: events reach PostHog without calling OpenPanel, only PostHog identity headers are exposed, and consent off stops capture.
- `server/apps/api/src/services/adapters/posthog.test.ts`: `$identify` comes before the fact, replays have the same uuid, and a rejected request has one attempt and does not throw.
- `server/apps/api/src/services/domain/product-events.test.ts`, `routes/stripe/checkout.test.ts`, `routes/stripe/route.test.ts`: PostHog browser identity reaches Stripe metadata and the sink.
- `packages/stage-ui/src/libs/auth-fetch.test.ts`: PostHog identity headers go only to the API origin.
- Release verification: verify `POSTHOG_PROJECT_KEY` stays set on `ts-api`, remove `OPENPANEL_*` variables from `ts-api`, and confirm live browser and server events land in PostHog with no OpenPanel requests from new deployments.
