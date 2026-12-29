---
title: Random chat
sdk: docker
app_port: 7860
---

# Random chat server

An Omegle-style random chat backend: Node.js + TypeScript, Socket.IO, Redis-backed
matching, PostgreSQL session records, Docker, Nginx. Built in phases; this is
phase 1 (text chat).

## What works today

- Anonymous identity: `POST /api/session` returns a user id and an HMAC-signed token.
- Random matching with the rules the project asked for:
  - never matched with yourself
  - never two partners at once
  - `chat:next` and `chat:disconnect`
  - a queue for unmatched users, with queue position
  - reconnect inside a grace period keeps the chat; after it, the partner is told
- Text chat with per-message ids, ordered delivery, length limits and control-character stripping.
- Rate limiting (Redis token buckets, per user and per IP) and per-IP connection caps.
- Health checks (`/healthz`, `/readyz`), metrics (`/metrics`), stats (`/api/stats`).
- Two storage modes from the same code:
  - `redis` - Redis + PostgreSQL, several instances behind a load balancer
  - `memory` - one process, no external services (the free hosting mode)
- Migrations, Dockerfile, docker-compose (Postgres + Redis + backend + Nginx), Render blueprint.
- Test client at `/` (served by the API in development).

The front matter above is what a Hugging Face Space reads to build this project as a Docker Space; GitHub shows it as a small table.

## Quick start (no Docker, single instance)

```bash
npm install
cp .env.example .env          # then set STORAGE_MODE=memory
npm run build
STORAGE_MODE=memory SESSION_SECRET=dev-secret-at-least-16-chars npm start
# open http://localhost:8080
```

## Quick start (full stack)

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, REDIS_PASSWORD, SESSION_SECRET
docker compose up -d --build
docker compose logs -f backend
# open http://localhost
```

## Safety

An anonymous stranger chat needs guards before it goes public. These are in place and tested:

- **18+ gate** - the client shows an age confirmation before the queue, and the server refuses
  `chat:start` / `chat:next` without `{adult: true}` (`AGE_CONFIRMATION_REQUIRED`).
- **Content filter** - every outgoing message is checked before delivery. Profanity, slurs,
  sexual content and any mention of minors are refused with `MESSAGE_BLOCKED`; the message is
  never delivered. Cheap obfuscations (`sh1t`, `@ss`) are normalised before matching.
- **Report** - one tap ends the chat and stores the reason plus the last 10 messages of that
  session. The excerpt and the report are deleted after `REPORT_RETENTION_HOURS` (24 by default).
- **Block** - one tap ends the chat and the pair is never matched again while the block lasts.
- **Rules page** - `/rules`, linked from the chat screen.
- **Kill switch** - `POST /admin/kill {userId}` with `x-admin-token` ends any session instantly
  and disconnects that user; works in both storage modes. `GET /admin/reports` and
  `POST /admin/purge` are there for review and cleanup.

## Layout (fixed by the project specification)

```
backend/     process entry, HTTP app, server factory
frontend/    browser client (test client in phase 1)
websocket/   socket.io gateway, auth, handlers, payload validation
matching/    Redis engine, memory engine, sweeper, shared port
database/    pool, migration runner, migrations, repositories
redis/       clients, key builder, rate limiting
webrtc/      audio/video (phase 2)
admin/       admin dashboard (phase 3)
monitoring/  health, readiness, metrics
docker/      Dockerfile, nginx, redis and postgres config
tests/       integration, load, helpers
config/      environment and limits
docs/        architecture, api, run, deploy, testing
```

## Documentation

- `docs/architecture.md` - how matching works and why it is atomic
- `docs/api.md` - HTTP and socket events
- `docs/run.md` - local development and production commands
- `docs/deploy-free.md` - free single-instance deploy (Render)
- `docs/deploy-vps.md` - VPS deploy with Docker, domain and SSL
- `docs/testing.md` - what the tests cover and how to run them
