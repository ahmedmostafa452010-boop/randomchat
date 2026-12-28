# Running the server

## Requirements

- Node.js 20 or newer (22 recommended)
- For `STORAGE_MODE=redis`: Redis 6.2+ and PostgreSQL 13+
- For Docker: Docker 24+ with the compose plugin

## Local development

```bash
npm install
cp .env.example .env

# single instance, no external services
STORAGE_MODE=memory SESSION_SECRET=dev-secret-at-least-16-chars npm run dev

# or the full stack against your own Redis/PostgreSQL
#   REDIS_URL=redis://127.0.0.1:6379/0
#   DATABASE_URL=postgres://user:pass@127.0.0.1:5432/randomchat
npm run dev
```

`npm run dev` watches TypeScript and restarts the process. The test client is at
`http://localhost:8080` when `SERVE_STATIC=true`.

## Production build

```bash
npm ci
npm run build            # compiles to dist/ and copies migrations
npm run migrate:prod     # optional: migrations also run on boot when RUN_MIGRATIONS=true
NODE_ENV=production STORAGE_MODE=redis node dist/backend/main.js
```

## Docker (Redis + PostgreSQL + Nginx)

```bash
cp .env.example .env
# set POSTGRES_PASSWORD, REDIS_PASSWORD and SESSION_SECRET in .env
docker compose up -d --build
docker compose ps
curl -f http://localhost/healthz
```

Scale out (matching stays consistent because of the Redis engine and adapter):

```bash
docker compose up -d --scale backend=4
```

## Environment

Every variable is documented in `.env.example`. The ones that matter most:

| Variable | Meaning |
|---|---|
| `STORAGE_MODE` | `redis` (multi-instance) or `memory` (single instance, no Redis/PostgreSQL) |
| `SESSION_SECRET` | signs identity tokens; 32+ random chars in production |
| `MATCH_GRACE_MS` | how long a dropped client's chat is held open |
| `MSG_RATE_PER_SEC` / `MSG_RATE_BURST` | per-user message rate limit |
| `MAX_CONNECTIONS_PER_IP` | concurrent sockets per IP |
| `TRUST_PROXY` | set to 1 behind Nginx or a load balancer |

## Operations

```bash
curl -f  https://your-domain/healthz   # process alive
curl -f  https://your-domain/readyz    # Redis + PostgreSQL reachable
curl -s  https://your-domain/metrics | jq
```

Logs are JSON on stdout (`pino`), one object per line, with `LOG_LEVEL` control.
