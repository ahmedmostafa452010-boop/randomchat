# Testing

## Run

```bash
npm test              # build, then every integration test (serially)
npm run test:only     # tests only, against the existing build
npm run typecheck     # TypeScript, no emit
npm run load:smoke -- 300   # N clients: connect, pair, message, report timings
```

Integration tests start a real server (real Redis, real PostgreSQL, real
sockets). They need both services reachable through `.env`:

```
REDIS_URL=redis://127.0.0.1:6379/0
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/randomchat
```

Test files run **serially** (`--test-concurrency=1`): they share one Redis
database and one PostgreSQL database, and each file flushes state between tests.

## What is covered

`tests/integration/matching.test.ts`
- two waiting clients pair with each other, same room, correct roles
- a lone client waits, is never matched with itself, and is never queued twice
- a client cannot hold two partners at once (`ALREADY_CHATTING`)
- `next` leaves the partner and matches the next waiting client
- `disconnect` ends the chat for both sides; the partner can queue again
- queue position is reported, and a new client takes the waiting slot
- reconnecting with the same token restores the chat and messages still flow
- six clients form three rooms with symmetric, distinct partners

`tests/integration/messaging.test.ts`
- messages arrive with ids, in order, exactly once, in both directions
- empty and over-long messages are rejected
- a client outside a chat cannot send (`NOT_CONNECTED`)
- control characters are stripped before delivery
- a message flood is rate limited and the partner only gets what was accepted

`tests/integration/concurrency.test.ts`
- 200 clients connect at once and pair into 100 distinct rooms, no self-matches,
  no duplicate partners
- 101 clients: 50 rooms plus one queued client
- 40 messages across 20 rooms, every one delivered

`tests/integration/reconnect.test.ts`
- reconnect inside the grace period keeps the chat
- staying away past the grace period drops the session (`timeout`)
- a duplicate connection replaces the older socket without ending the chat

`tests/integration/health.test.ts`
- `/healthz`, `/readyz`, `/metrics`, `/api/stats`, `/api/version`
- `POST /api/session` issues a token that verifies; a forged token is refused
- per-IP session rate limit and per-IP connection cap

`tests/integration/memory-mode.test.ts`
- the free single-instance mode: health, 20 clients into 10 rooms, next,
  disconnect, reconnect

## Numbers actually measured here

On the machine this was built on (2 vCPU, ~1 GB RAM, all processes local):

| Measurement | Result |
|---|---|
| 200 clients pairing into 100 rooms | ~90 ms |
| 101 clients pairing into 50 rooms | ~45 ms |
| 40 messages across 20 rooms | ~12 ms |

These are pairing and delivery latencies, not a capacity limit test. A real load
test (thousands of clients, CPU/memory curves, sustained message rate) is a
separate phase, and no larger number is claimed until it is measured.
