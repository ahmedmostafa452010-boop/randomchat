# VPS deploy (Docker, domain, SSL)

For hundreds of concurrent chats, or when several instances are needed.

## 1. Server

Any 2 vCPU / 2 GB VPS with Docker installed. Open ports 80 and 443.

```bash
git clone <your-repo> randomchat && cd randomchat
cp .env.example .env
```

Set in `.env`:

```
POSTGRES_PASSWORD=<random>
REDIS_PASSWORD=<random>
SESSION_SECRET=<random 32+ chars>
CORS_ORIGIN=https://your-domain.com
```

## 2. Start

```bash
docker compose up -d --build
docker compose ps
curl -f http://localhost/healthz
```

Migrations run automatically on boot (`RUN_MIGRATIONS=true`).

## 3. Domain

Point an `A` record for `your-domain.com` at the server IP. Verify:

```bash
dig +short your-domain.com
```

## 4. SSL (Let's Encrypt)

```bash
docker run --rm -v "$PWD/letsencrypt:/etc/letsencrypt" \
  -v "$PWD/certbot-www:/var/www/certbot" \
  certbot/certbot certonly --standalone -d your-domain.com \
  --email you@example.com --agree-tos --no-eff-email
```

Mount `./letsencrypt:/etc/letsencrypt:ro` and `./certbot-www:/var/www/certbot:ro`
into the nginx service, then add the 443 server block that is commented at the
bottom of `docker/nginx/nginx.conf` and reload:

```bash
docker compose exec nginx nginx -s reload
```

Renewal: run certbot twice a day from cron with `certbot renew --webroot -w /var/www/certbot`
and reload nginx afterwards.

## 5. Backups

PostgreSQL:

```bash
docker compose exec -T postgres pg_dump -U randomchat randomchat | gzip > backup-$(date +%F).sql.gz
# restore
gunzip -c backup-2026-12-29.sql.gz | docker compose exec -T postgres psql -U randomchat randomchat
```

Redis (matching state; optional - losing it only drops live chats):

```bash
docker compose exec redis redis-cli --no-auth-warning -a "$REDIS_PASSWORD" BGSAVE
docker cp $(docker compose ps -q redis):/data/dump.rdb ./redis-backup-$(date +%F).rdb
```

## 6. Scaling

```bash
docker compose up -d --scale backend=4
```

Nginx resolves the `backend` service name to all replicas. Matching stays
correct because every state change is a Lua script inside Redis, and the Redis
adapter carries events between instances. Keep `MAX_CONNECTIONS_PER_IP` and the
Nginx `limit_conn` in step with the number of replicas.

## 7. Updating

```bash
git pull
docker compose up -d --build
docker compose logs -f backend
```
