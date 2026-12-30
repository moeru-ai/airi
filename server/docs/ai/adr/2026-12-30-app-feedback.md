# App feedback

Status: proposed

## Decision and scope

A signed-in client sends a request UUID, a message and the app version to
`POST /api/v1/feedback`. The API derives ownership from the session. It returns
the request ID after the database confirms the write. A retry with the same
ID and payload succeeds. Reusing the ID with different content returns 409.
Account deletion removes the feedback. Operators with database access can
look up a report by its request ID in `app_feedback`.

A user may select one JPEG (up to 2 MiB) per report. The API binds its
upload session to the owner, feedback purpose and request UUID. Only object
metadata lives on the report. A repeated reservation for a completed upload
returns its ID without a new PUT. New reservations return 201 and replays
return 200 with the same resource shape.

On account removal the API removes reports and marks every screenshot
session aborted in one transaction. These rows survive deletion of the user.
Keep objects and markers until the reservation expires because signed PUTs
cannot be revoked. Before enabling the routes, schedule one external job every five minutes
with the API database and private bucket configuration:
`pnpm -F @proj-airi/api-server exec tsx src/scripts/reclaim-feedback.ts`.
Each invocation reclaims at most 100 expired incomplete or aborted screenshots,
including those of deleted users. Alert on nonzero exit and retry the next run.
The API replicas do not poll.
Remove a marker only after object deletion succeeds. Completed screenshots
of live reports are excluded.

## Non-goals

No automatic submission, chat history, logs, public read endpoint or sync feed.
The client does not submit anything until the user confirms.

## Module dependencies

```text
external job → upload sessions → PostgreSQL + object store
app → feedback route → auth guard + rate limiter
                     → feedback service → Drizzle → PostgreSQL
                                        → upload sessions → object store
```

## Affected files

```text
server/apps/api/
  drizzle/0045_app_feedback.sql and meta/
  src/
    app.ts
    scripts/reclaim-feedback.ts
    routes/feedback.ts and feedback.test.ts
    services/domain/feedback.ts and upload-sessions.ts
    schemas/feedback.ts and index.ts
```

## Sequence

```mermaid
sequenceDiagram
  opt Screenshot selected
    Client->>API: POST /api/v1/feedback/screenshots with request ID, size and SHA-256
    API-->>Client: Upload ID and optional signed PUT
    Client->>Store: Upload JPEG if required
  end
  Client->>API: Submit report with request ID and optional upload ID
  API->>API: Authenticate, limit and validate
  opt Screenshot attached
    API->>Store: Verify size, checksum and JPEG signature
  end
  API->>Postgres: Insert once per account and request ID
  Postgres-->>API: New row or existing payload
  API-->>Client: Receipt or conflict
  opt Account removed
    API->>Postgres: Abort screenshot sessions and delete reports
    Job->>Store: Delete expired objects on a later sweep
    Job->>Postgres: Remove successfully reclaimed markers
  end
```

## Test plan

Check authentication, validation, receipt identity, retries, conflicting requests,
account isolation, upload ownership, JPEG signature, deletion and the migration on an empty test database.

## Admin review

Only the authenticated admin console may read feedback and edit its status
and internal note. Keep these fields out of the app response and MCP.
Use a revision check for concurrent edits and audit access without note text.
List results should contain only a preview. Request a temporary screenshot link on demand.
No changes to submitted text and no outbound replies.
