# API

Base URL: your deployment. Sockets use the same origin, path `/socket.io`.

## HTTP

### `POST /api/session`

Creates an anonymous identity. Rate limited per IP (`SESSION_RATE_PER_MIN`).

```json
{ "userId": "uuid", "token": "userId.issuedAt.hmac", "expiresIn": 604800, "socketPath": "/socket.io" }
```

Store `token` in the browser (localStorage) and send it in the socket handshake.
The same token restores your session after a reconnect.

### `GET /healthz`

Liveness only. `200` with `{status, service, version, mode, uptimeSeconds}`.

### `GET /readyz`

`200` when the storage backend answers, `503` otherwise, with per-dependency
latency (`redis`, `database`, or `memory`).

### `GET /metrics`

JSON counters: `online`, `queued`, `activeRooms`, `reconnecting`, `sessionsToday`,
`openSessionsInDb`, process `rssMb`, `heapUsedMb`, CPU times.

### `GET /api/stats`

Public counters for the client: `online`, `queued`, `activeRooms`, `sessionsToday`.

### `GET /api/version`

`{service, version, node, mode}`.

## Socket.IO

Handshake: `io('/', { auth: { token } })`. A missing or forged token is refused
with `connect_error` message `INVALID_TOKEN`; IP limits produce
`RATE_LIMITED` or `TOO_MANY_CONNECTIONS`.

### Client -> server

| Event | Payload | Ack |
|---|---|---|
| `chat:start` | `{}` | `{ok, status: 'queued'\|'matched', partnerId?, roomId?}` |
| `chat:next` | `{}` | same as `chat:start` (leaves the current partner first) |
| `chat:disconnect` | `{}` | `{ok, status}` |
| `chat:message` | `{text, clientId?}` | `{ok, id, at}` or `{ok:false, code}` |
| `chat:typing` | `{typing: boolean}` | none |
| `chat:report` | `{reason: 'sexual_content'\|'harassment'\|'minor_safety'\|'spam'\|'other', note?}` | `{ok, id}` |
| `chat:block` | `{}` | `{ok}` |

### Server -> client

| Event | Payload |
|---|---|
| `session:ready` | `{userId, state, partnerId?, roomId?}` |
| `session:replaced` | the same identity connected elsewhere; this socket is closing |
| `queue:waiting` | `{position, since}` |
| `chat:matched` | `{roomId, partnerId, role: 'initiator'\|'responder'}` |
| `chat:message` | `{id, text, at, from: 'stranger'}` |
| `chat:typing` | `{typing}` |
| `chat:partner:left` | `{reason: 'next'\|'disconnect'\|'timeout', roomId?}` |
| `chat:partner:reconnecting` | `{graceMs}` |
| `chat:partner:back` | `{roomId?}` |
| `chat:disconnected` | `{}` |
| `chat:report:received` | `{reportId}` |
| `chat:blocked` | `{roomId?}` |
| `chat:error` | `{code, message?, retryAfterMs?, partnerId?, roomId?}` |

Error codes: `INVALID_PAYLOAD`, `INVALID_TOKEN`, `RATE_LIMITED`,
`TOO_MANY_CONNECTIONS`, `NOT_CONNECTED`, `ALREADY_CHATTING`, `MESSAGE_BLOCKED`,
`AGE_CONFIRMATION_REQUIRED`, `INTERNAL`.

`chat:start` and `chat:next` require `{adult: true}`: the server refuses to queue a client
that has not confirmed it is 18 or older.

## Admin (moderation)

All admin routes need the `x-admin-token` header matching `ADMIN_TOKEN`; without it they answer
`401`, and with `ADMIN_TOKEN` unset they answer `503`.

- `POST /admin/kill` `{userId}` - ends that user's session instantly, notifies the partner
  (`chat:partner:left` reason `moderator`) and disconnects the user's sockets.
- `GET /admin/reports?limit=50` - recent reports with their message excerpts.
- `POST /admin/purge` - deletes expired reports and blocks now (the sweeper also does this).
