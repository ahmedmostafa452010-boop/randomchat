# Free deploy (single instance)

The `memory` mode runs the whole server in one process: no Redis, no PostgreSQL,
no card. It is the same project, the same socket handlers, the same client.

Limits of the free tier, stated plainly:

- **One instance only.** No horizontal scaling, because matching lives in the process.
- **State is lost on restart.** Sessions, rooms and counters reset; connected
  clients simply reconnect and rematch.
- **Free hosts sleep.** After ~15 minutes without traffic the service stops and
  the first request takes ~30 seconds to wake it.
- Memory and CPU on a free instance are small: expect a few dozen concurrent
  chats, not thousands.

## Render (blueprint included)

`render.yaml` in the project root describes the service, so Render can deploy it
without any manual configuration:

1. Create a free Render account (GitHub or email signup).
2. Push this project to a GitHub repository.
3. In Render: **New +** -> **Blueprint** -> pick the repository -> **Apply**.
4. Render builds `npm ci && npm run build` and starts `node dist/backend/main.js`
   with `STORAGE_MODE=memory` and a generated `SESSION_SECRET`.
5. The service URL (https://<name>.onrender.com) serves the client; WebSockets
   work on the free plan.

## Koyeb (no blueprint)

1. Free Koyeb account.
2. **Create Service** -> GitHub repository -> Builder: Buildpack.
3. Run command: `node dist/backend/main.js`; build command `npm ci && npm run build`.
4. Environment: `STORAGE_MODE=memory`, `NODE_ENV=production`, `SERVE_STATIC=true`,
   `SESSION_SECRET=<random 32+ chars>`, `TRUST_PROXY=1`.
5. Expose port 8080 with HTTP health check `/healthz`.

## Verify after deploy

```bash
curl -s https://<your-url>/healthz        # {"status":"ok","mode":"memory",...}
curl -s https://<your-url>/readyz         # {"status":"ready","checks":{"memory":{"ok":true}}}
```

Open the URL in two browsers (or a browser and a phone), press **Start** in both,
and they are matched with each other.
