# Operations: health, keep-alive, limits

## Health check
`GET https://random-egy.vercel.app/api/health` (Vercel function, `frontend/public/api/health.js`)

Answers `200 {"status":"healthy"}` only when all four checks pass, otherwise `503 {"status":"down"}` with each check's status and latency:
- `site` - the page itself returns 200 and really is the Random EGY page
- `supabase_auth` - `GET /auth/v1/health` answers 200
- `supabase_db` - the REST endpoint answers (a 401 is fine: it proves the database is up and refusing anonymous table reads)
- `supabase_realtime` - the realtime endpoint answers (a 401 is fine, same reason)

## Keep-alive
`GET https://random-egy.vercel.app/api/keepalive`, run daily at 03:17 by the Vercel cron in `vercel.json`.
It touches auth, runs a real database read and calls `chat_purge_reports()` (which also clears expired reports, stale queue rows and dead rooms). That is enough activity to stop the free project pausing after 7 idle days.

## Free-tier limits (checked 2026-12-30)
| | Free | First paid step |
| --- | --- | --- |
| Supabase | 500 MB DB, 5 GB egress, 2 projects, **200 concurrent realtime connections, 100 messages/sec**, pauses after 7 idle days | Pro $25/mo: 10,000 connections, 2,500 msg/sec, 8 GB DB, no pausing |
| Vercel | Hobby: static + functions + 2 daily crons, ~100 GB bandwidth | Pro $20/mo per seat |
| Metered TURN (Open Relay free) | 500 MB/month relayed, hard-capped, no card on file | Growth $99/mo for 150 GB |

The credential-scoped TURN apiKey lives in the Vercel environment as `METERED_TURN_API_KEY` (plus
`METERED_DOMAIN`); the account secret key (`METERED_SECRET_KEY`) stays there and in the vault, used
only to create or rotate credentials, and the page only ever sees one credential's relay username
and password.

The first wall is concurrent connections, not storage.

## Session rules
- 30 minutes per session, enforced by `chat_rooms.expires_at` and `chat_reap_expired()` on every poll.
- A freed slot matches the two oldest waiting users immediately, inside the same call, under one advisory lock.
- Queue rows older than 20 seconds are ignored, so a closed tab cannot be matched.
