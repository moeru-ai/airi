# @proj-airi/server-sdk-shared

Contracts between the AIRI API and its clients: the Eventa contracts of the hosted chat WebSocket, and the inference request size.

## Usage

```shell
ni @proj-airi/server-sdk-shared -D
pnpm i @proj-airi/server-sdk-shared -D
```

```typescript
import type { WireMessage } from '@proj-airi/server-sdk-shared'

import { newMessages, pullMessages, sendMessages } from '@proj-airi/server-sdk-shared'
```

The package uses Eventa `1.0.0-beta.15`. Its WebSocket adapter accepts beta.13
`id/type/payload` envelopes and sends these fields with current envelopes.

`/ws/chat` keeps query-token authentication for deployed clients. `/ws/v2/chat`
authenticates after the WebSocket opens with `chat:authenticate`.

## Inference request size

`INFERENCE_MAX_REQUEST_BYTES` is the largest request body that the AIRI API accepts on chat completions and responses. The API applies it after authentication. A client keeps each request under it.

```typescript
import { INFERENCE_MAX_REQUEST_BYTES } from '@proj-airi/server-sdk-shared'
```

## License

[MIT](../../../LICENSE)
