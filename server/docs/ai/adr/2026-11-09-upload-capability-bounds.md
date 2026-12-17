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
  Client->>Domain: Reserve size and digest
  Domain->>Sessions: Lock owner and count live capabilities
  Sessions-->>Domain: One pending session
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

Exercise fresh and replayed reservations, same-model duplicates, aborted and
expired replays, late signing, and publication against replaced metadata in PGlite.
Check the real SDK's canonical signed headers and signatures. Use an independent
SigV4 verifier with a local HTTP receiver to prove tampered length is rejected
before storage and normal browser-derived length works. Keep checksum, format,
ownership, completion, and optional configured S3 integration tests.
