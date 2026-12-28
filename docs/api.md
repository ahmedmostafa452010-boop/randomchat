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
| `chat:error` | `{code, message?, retryAfterMs?, partnerId?, roomId?}` |

Error codes: `INVALID_PAYLOAD`, `INVALID_TOKEN`, `RATE_LIMITED`,
`TOO_MANY_CONNECTIONS`, `NOT_CONNECTED`, `ALREADY_CHATTING`, `INTERNAL`.
