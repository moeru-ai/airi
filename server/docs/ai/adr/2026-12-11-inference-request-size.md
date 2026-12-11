# Inference request size

Status: proposed

## Context

A chat turn can carry inline images, for example a desktop screenshot that a Computer Use tool returns.
The chat completions route kept the 1 MiB API default. One screenshot of a high-density display is larger than that.
The API rejected such a request with 413 before it reached a model, and the turn failed.
The Responses route already accepts 40 MiB after authentication, for the same reason (see `2026-09-15-hosted-responses.md`).
The client did not know any limit, so it could not keep its requests under it.

## Decision

- The inference routes, chat completions and responses, accept the same request size after authentication.
- `@proj-airi/server-sdk-shared` exports this size as `INFERENCE_MAX_REQUEST_BYTES` (40 MiB). The API and the client read this one value.
- The API checks the sign-in on these routes before it reads a body of this size. An unauthenticated request gets 401, not a 40 MiB read.
- Other API routes keep the 1 MiB default.
- Before each model request to the AIRI service, the client measures the request.
  - When the request is larger than the limit, the client encodes the larger inline images as JPEG at the same pixel size. Screen coordinates that the model reads from an image stay valid.
  - When the request is still too large, the client leaves out images, oldest first, and puts a short text in their place.
  - The stored chat history keeps every image.

## Scope

- `server/apps/api/src/app.ts`: the body limits of the inference routes.
- `server/packages/server-sdk-shared`: the shared limit.
- `packages/stage-ui`: the request size budget before each request to the AIRI service.

## Non-goals

- Limits of third-party services. The client does not know them, so their requests go out as they are.
- Smaller screenshots in `computer-use-mcp`. The model can act on global screen coordinates, so the service keeps the full pixel size.
- Upload of media by URL or by file ID.

## Module dependencies

```mermaid
flowchart LR
  Shared["server-sdk-shared: INFERENCE_MAX_REQUEST_BYTES"]
  API["api: inference body limit"]
  Chat["stage-ui chat store: per-request preparation"]
  Budget["stage-ui: fitRequestSize"]
  Encoder["stage-ui: encodeImageSmaller"]
  Shared --> API
  Shared --> Chat
  Chat --> Budget
  Budget --> Encoder
```

## Affected files

```text
server/
├── packages/server-sdk-shared/src/gateway.ts    # The shared limit
├── apps/api/src/app.ts                          # Auth, then the limit, on both inference routes
└── apps/api/src/app.test.ts                     # 401 before the read, larger body accepted, other routes keep 1 MiB
packages/stage-ui/src/
├── libs/request-size-budget.ts                  # Encode images, then leave out the oldest
├── libs/encode-image-smaller.ts                 # JPEG at the same pixel size
└── stores/chat.ts                               # Calls the budget for the AIRI service
```

## Sequence

```mermaid
sequenceDiagram
  participant Loop as Agent loop
  participant Prep as Per-request preparation
  participant API as AIRI API
  participant Up as Model upstream
  Loop->>Prep: Next model request (with a screenshot)
  Prep->>Prep: Measure the request
  alt Larger than INFERENCE_MAX_REQUEST_BYTES
    Prep->>Prep: Encode large images as JPEG, same pixel size
    Prep->>Prep: Still too large: leave out the oldest images
  end
  Prep->>API: POST /api/v1/openai/chat/completions
  API->>API: Authenticate, then read up to the limit
  API->>Up: Forward
```

## Test plan

- API: an unauthenticated large body gets 401 on both inference routes. An authenticated body larger than 1 MiB passes the limit on both. Another route still returns 413.
- Client: a request that fits stays as it is. Large images are encoded first. When that is not enough, the oldest images are left out and the newest stay. A round whose image changed drops its native provider messages, so the old image cannot replay.
