# Cloud events stream for retention analytics

Status: accepted

## Context

AIRI Cloud (`proj-airi/backend`) owns daily check-in claims.
Product analytics tracks `daily_checkin_completed` as a low-volume retention anchor so PostHog can compute retention cohorts without querying the primary OLTP database.

The resource API (`@proj-airi/api-server`) owns `productEventService` and forwards server-confirmed product events to PostHog and OpenPanel.
Cloud does not connect to PostHog directly, and synchronous HTTP forwarding from Cloud to the API creates coupling on the check-in write path.

Cloud already shares `account-events` with the API and Auth.
Its `cloud-inbox` consumer reads every entry on `account-events` and logs warnings on unknown event types.
Publishing analytics-only Cloud facts onto `account-events` creates unnecessary traffic and warnings in Cloud.

## Decision

### 1. Dedicated `cloud-events` Redis Stream contract

Define `cloudEventsStream` in `@proj-airi/backend-shared/redis-stream` under `server/packages/backend-shared/src/redis-stream/streams/cloud-events.ts`.

- Stream key: `cloud-events` with approximate cap `maxLength: 100_000`.
- Event type: `daily_checkin.completed` at `version: 1`.
- Event ID: `daily-checkin:<userId>:<day>`, where `<day>` is the UTC calendar date in `YYYY-MM-DD` format.
- Payload fields: `userId` (non-empty string), `day` (`YYYY-MM-DD`), `grantedFlux` (non-negative integer), and `rewardFlux` (non-negative integer).
- Optional streak payload fields: `currentStreak` (non-negative integer), `longestStreak` (non-negative integer), and `totalDays` (non-negative integer). These stay optional under `version: 1` so the consumer accepts entries emitted before and after Cloud ships streak tracking.

Cloud publishes `daily_checkin.completed` asynchronously after committing a check-in claim.
Publish failures log a warning and do not roll back the user claim.

### 2. In-process API consumer and dead-letter handling

Add `cloudEventsConsumer` to `createApiStreamConsumers` in `server/apps/api/src/consumers/index.ts`.

- Consumer group: `api-cloud-events`.
- Dead-letter stream: `cloud-events:api-cloud-events:dead`.
- Handler: maps `daily_checkin.completed` to `productEventService.track` with `feature: 'retention'`, `action: 'daily_checkin_completed'`, `status: 'succeeded'`, `source: 'cloud.checkin'`, `eventId: entry.id`, and metadata `{ day, granted_flux, reward_flux }`. When present on the entry, it also includes `current_streak`, `longest_streak`, and `total_days` in metadata.
- Lifecycle: `createApiStreamConsumers` starts `cloudEventsConsumer` alongside `userDeletionConsumer` and `authEventsConsumer`, stops previously started consumers if startup fails, and stops all three on graceful shutdown.

### 3. Replay and deduplication

`cloudEventsConsumer` passes `entry.id` (`daily-checkin:<userId>:<day>`) as `eventId` to `productEventService.track`.
PostHog deduplicates retries and replays by `uuid` derived from `eventId`.
Because a user claims at most once per UTC day, duplicate deliveries of the same day collapse to one retention anchor event.

## Scope

- New stream definition `server/packages/backend-shared/src/redis-stream/streams/cloud-events.ts` and unit tests
- Re-export of `cloudEventsStream` and `CloudEventPublisher` from `@proj-airi/backend-shared/redis-stream`
- New `api-cloud-events` consumer in `server/apps/api/src/consumers/index.ts` and tests in `server/apps/api/src/consumers/index.test.ts`
- Producer in `proj-airi/backend` (`internal/cloudcheckin`) publishing `daily_checkin.completed` to `cloud-events`

## Non-goals

- Move check-in ownership or ledger accounting out of `proj-airi/backend`
- Emit high-volume Flux ledger or budget totals through `cloud-events`
- Split a standalone worker process for API stream consumers

## Module dependencies

```mermaid
flowchart LR
  CloudCheckin[Cloud proj-airi/backend] -->|XADD daily_checkin.completed| CloudStream[(Redis cloud-events)]
  ApiConsumers[api/consumers] -->|XREADGROUP api-cloud-events| CloudStream
  ApiConsumers --> StreamPkg[packages/backend-shared/redis-stream]
  ApiConsumers --> ProductEvents[ProductEventService]
  ProductEvents --> Analytics[PostHog / OpenPanel]
```

## Affected files

```text
server/
  docs/ai/adr/
    2026-12-06-cloud-events-stream.md
  packages/
    backend-shared/
      src/redis-stream/
        index.ts
        streams/
          cloud-events.ts
          cloud-events.test.ts
  apps/
    api/
      src/consumers/
        index.ts
        index.test.ts
```

## Event sequence

```mermaid
sequenceDiagram
  participant C as Cloud check-in service
  participant R as Redis cloud-events
  participant A as API cloudEventsConsumer
  participant P as ProductEventService
  C->>C: Commit daily check-in claim in Postgres
  C->>R: XADD cloud-events daily_checkin.completed (id = daily-checkin:<userId>:<day>)
  A->>R: XREADGROUP api-cloud-events
  A->>P: track(daily_checkin_completed, eventId = entry.id)
  A->>R: XACK
```

## Rollout

1. Deploy `@proj-airi/api-server` (`ts-api`) first. On startup, `api-cloud-events` creates its consumer group on `cloud-events` with `MKSTREAM`. Deploying the consumer before any producer schema addition also prevents strict schema validation from dead-lettering newly added optional fields such as `currentStreak`, `longestStreak`, and `totalDays`.
2. Deploy `proj-airi/backend` (`airi-cloud`) after `ts-api` is healthy so the first published `daily_checkin.completed` entry is consumed immediately.

## Test plan

- Test `cloudEventsStream` serialization, validation, optional streak counters, and rejection of invalid `day` or negative Flux amounts in `@proj-airi/backend-shared`.
- Test `api-cloud-events` consumption, metadata mapping (with and without streak counters), `eventId` forwarding, and graceful stop behavior in `server/apps/api/src/consumers/index.test.ts`.
- Test Cloud stream publishing and best-effort error handling in `proj-airi/backend`.
