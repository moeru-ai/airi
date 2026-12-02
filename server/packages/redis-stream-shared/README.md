# `@proj-airi/redis-stream-shared`

Typed Redis Streams infrastructure and shared cross-service event contracts for AIRI backend services.

## What it does

- Defines typed Redis Streams with Valibot payload validation (`defineStream`).
- Publishes flat string envelopes with `XADD MAXLEN ~` (`createStreamPublisher`).
- Runs consumer group loops with `XREADGROUP`, `XAUTOCLAIM` retries, and dead-letter streams (`createStreamConsumer`).
- Exports shared stream contracts: `accountEventsStream` (`account-events`) and `authEventsStream` (`auth-events`).

## How to use it

1. Create a publisher with `createStreamPublisher(redis, accountEventsStream)`.
2. Create a consumer with `createStreamConsumer(redis, accountEventsStream, handlers, options)`.
3. Register `consumer.start()` and `consumer.stop()` with `injeca` lifecycle hooks.

## When to use it

- Use this package when a backend service publishes or consumes durable cross-service events over Redis Streams.

## When not to use it

- Do not use Redis Streams as primary truth for financial ledgers. Keep billing truth in PostgreSQL.
- Do not use this package for ephemeral live fan-out that belongs on Redis Pub/Sub.
