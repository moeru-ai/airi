# Upload capability bounds

Status: accepted

## Decision and scope

Keep the direct PUT protocol and the existing owner transaction lock. An exact
request replay keeps its session. A new request can reserve another target, even
for the same model, only when quota covers all existing live targets as well.
The client saves the request ID before it reserves quota. Retries for the same
bytes reuse that ID. If the store already has the bytes, completion verifies them.
A definitive reservation refusal or expiry clears the saved ID. The next attempt
uses the latest local metadata. A timeout keeps the saved ID for replay.

Count all unexpired, uncompleted upload sessions against quota, including aborted
sessions. Aborting a row does not revoke an issued URL. Never re-sign expired or
aborted sessions. Limit each signed URL to the remaining reservation lifetime.
Bind publication to the verified session's size, digest, format, and object key.

Every direct upload signs an exact Content-Length in addition to the checksum and
write-once headers. Display model and attachment uploads share the signer. The
browser supplies Content-Length from its body. Keep completion verification.

This change adds no proxy, cleanup worker, or storage framework. Expired incomplete
objects still require the deployment's external cleanup policy. This admission
budget does not prove total physical bucket usage. A compatible store must enforce
SigV4 signed headers and HTTP body framing. Tests against a local verifier do not
certify a production storage deployment.

## Display model reservations

For a new request to `POST /api/v1/display-models/uploads`, the API counts
ready models, all live reservations for this account and purpose, and the new file.
If the total exceeds the quota, the API checks which reservations caused the refusal.
Neither refusal creates a session or signs a target.

- If the file fits without the live reservations for this model, the API returns
  HTTP 429 (`TOO_MANY_REQUESTS`). Stage keeps the request ID and retries on a later
  sync. The earlier targets still count until completion or expiry.
- If the file still exceeds quota without those reservations, the API returns
  HTTP 402 (`PAYMENT_REQUIRED`, details code `DISPLAY_MODEL_QUOTA_EXCEEDED`).
  Stage clears the saved request ID and skips automatic retries.

An exact replay uses the existing session before the new reservation check.
If the upload already completed, the API returns `upload: null`.
Stage uses the trimmed reservation name as the last synced name.
If the user renamed the local model after the upload, Stage can detect that change.

## Dependencies

```mermaid
graph LR
  Client --> Route[Display model routes]
  Route --> Domain[Display model service]
  Domain --> Sessions[Upload sessions]
  Domain --> DB[(Postgres owner lock)]
  Sessions --> DB
  Sessions --> Store[S3 adapter and signer]
  Client --> Store
```

## Affected files

```text
packages/stage-ui/src/
  libs/file-transfer/request-error.ts
  libs/file-transfer/transfer-queue.ts
  services/display-model-sync.ts
  stores/display-model-cloud.ts
  stores/display-models.test.ts
server/apps/api/src/services/
  domain/attachments.ts
  domain/attachments.test.ts
  domain/direct-upload.ts
  domain/display-models.ts
  domain/display-models.test.ts
  domain/upload-sessions.ts
  adapters/object-store.ts
  adapters/object-store.test.ts
  adapters/object-store.upload-size.test.ts
  adapters/object-store.integration.test.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant Domain
  participant Sessions
  participant Store
  Client->>Domain: Reserve model, request ID, size and digest
  Domain->>Sessions: Lock owner and check request ID
  break Replay of a completed upload
    Domain-->>Client: No target, compare against trimmed name
  end
  opt New reservation
    Domain->>Sessions: Count all live bytes and bytes for this model
    break Over quota even without this model's reservations
      Domain-->>Client: 402, stop automatic retries
    end
    break Over quota only with this model's reservations
      Domain-->>Client: 429, keep request ID for a later sync
    end
    Domain->>Sessions: Reserve one target
  end
  Sessions-->>Domain: Pending session
  Domain->>Store: Sign exact length and remaining TTL
  Store-->>Client: Bounded PUT capability
  Client->>Store: PUT body matching signed headers
  Client->>Domain: Complete session
  Domain->>Domain: Check model metadata against session
  Domain->>Store: Verify size, checksum, and signature
  Domain->>Sessions: Lock owner and recheck publication binding
  Domain-->>Client: Published model
```

## Validation

Check that two live targets for one model block a third with HTTP 429.
After expiry, retry with enough quota. Check that other models can still cause HTTP 402.
Check that neither refusal signs another target.
In Stage, check the request ID after HTTP 429 and the absence of a background retry after HTTP 402.
After a lost completion reply, check that a local rename survives a replay of the trimmed name.

Exercise fresh and replayed reservations, same-model duplicates, aborted and
expired replays, late signing, and publication against replaced metadata in PGlite.
Check the real SDK's canonical signed headers and signatures. Use an independent
SigV4 verifier with a local HTTP receiver to prove tampered length is rejected
before storage and normal browser-derived length works. Keep checksum, format,
ownership, completion, and optional configured S3 integration tests.
