# Architecture

## Two modes, one codebase

| | `STORAGE_MODE=redis` | `STORAGE_MODE=memory` |
|---|---|---|
| Matching state | Redis (shared by all instances) | in-process maps |
| Rate limits | Redis token buckets | in-process buckets |
| Session records | PostgreSQL | counters in memory |
| Socket.IO adapter | Redis adapter (cross-instance rooms) | none |
| Instances | many behind Nginx / a load balancer | exactly one |
| Survives restart | yes | no |
| Use | VPS / paid hosting | free host (sleeps when idle) |

Both modes run the same HTTP app, the same socket handlers and the same client.
The switch is in `backend/server.ts`; the shared contracts are
`matching/port.ts`, `database/repositories/types.ts` and `redis/rate-limit.ts`.

## Matching state (redis mode)

One Redis hash holds every session, one list is the queue, one hash holds rooms:

```
sessions   HASH  userId -> {state, partner, room, socket, node, since, seen}
queue      LIST  userIds waiting, FIFO
rooms      HASH  roomId -> {a, b, since}
online     ZSET  userId -> last activity (presence)
reconnecting ZSET userId -> deadline (grace period)
```

Every state change is a Lua script, so it is atomic across instances:

- **enqueue** - if the user is already chatting, return the existing partner;
  otherwise pop queue entries until a live queued partner is found, pair both
  sides and create the room; if nobody is waiting, append to the queue.
  The script cannot pair a user with themselves (`cand ~= me`) and cannot pair
  a user twice (the "already chatting" branch).
- **leave** - end the room, set both sides idle, notify the partner.
- **markReconnecting** - on a dropped socket, hold the room for `MATCH_GRACE_MS`;
  a socket that is no longer the session's socket (it was replaced) changes nothing.
- **resume** - a returning client with the same token gets its partner and room back.
- **expireReconnecting** - the sweeper closes rooms whose grace period ran out.
- **pruneOnline** - drops presence entries for vanished clients.

Because the scripts run inside Redis, two instances can never both match the same
waiting user: whoever's script runs second sees the first user already `chatting`.

## Fan-out

Each socket joins a room named `u:<userId>`. Messages and partner events are
emitted to that room, so with the Redis adapter they reach the user's socket on
whichever instance holds it. No cross-instance room joins are needed.

## Grace period and reconnect

1. Socket drops while chatting: `markReconnecting` starts a timer for that user,
   the partner gets `chat:partner:reconnecting`.
2. Client reconnects with its stored token: `resume` finds the session still in
   `chatting`/`reconnecting`, re-attaches the new socket, and the partner gets
   `chat:partner:back`.
3. Nobody comes back: the sweeper expires the session and the partner gets
   `chat:partner:left` with reason `timeout`.

## Limits

All limits live in `config/limits.ts` (values from `.env`):

- messages per user: token bucket (`MSG_RATE_BURST`, `MSG_RATE_PER_SEC`)
- `chat:start` / `chat:next`: per-user bucket (`ACTION_RATE_*`)
- HTTP: per-IP bucket, plus a tighter bucket on `POST /api/session`
- connections: per-IP concurrent cap and per-IP connect rate

In redis mode the buckets are Redis keys, so the limits hold across instances.

## Safety layer

- The 18+ confirmation is part of the `chat:start` / `chat:next` payload, so a client that
  skips the screen is still refused by the server.
- Every outgoing message passes `websocket/content-filter.ts` before delivery. A refused
  message returns `MESSAGE_BLOCKED` to the sender and never reaches the partner.
- Delivered messages are appended to a per-room buffer (`redis/message-buffer.ts`) that expires
  after `BUFFER_TTL_SECONDS` (24h) and holds at most 20 entries. A report copies the last
  `REPORT_EXCERPT_MESSAGES` into the report row; the report row itself carries `expires_at`
  and is deleted by the sweeper once it passes.
- Blocks live in their own table (or in memory) with the same expiry, and the matcher checks
  `isBlocked()` before announcing a pair: a blocked pair is dropped and the waiting side is put
  back in the queue.
- `POST /admin/kill` calls the same `leave()` the clients use, so it behaves identically in the
  Redis and memory modes, then disconnects the user's sockets.

## Privacy

- Conversations are not stored. Only session metadata is written to PostgreSQL:
  room id, both user ids, start/end time, end reason, message count.
- Users never see another user's IP; the socket handshake address is only used for
  rate limiting.
- Audio/video is never recorded (phase 2 adds WebRTC without recording).

## Scaling path

1. One instance (`memory` mode) - a free host, a few dozen concurrent users.
2. One instance with Redis + PostgreSQL - a small VPS, hundreds of users.
3. Several backend replicas behind Nginx with the Redis adapter - thousands,
   bounded by Redis and by the number of sockets per Node process.
4. Redis Cluster / sharded adapters - tens of thousands.

Only step 1 and the socket limits of step 2 have been measured here; see
`docs/testing.md` for the numbers that were actually observed.
