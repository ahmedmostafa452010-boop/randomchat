# Supabase mode (free tier, no server)

The VPS mode in this repo (Node + Socket.IO + Redis + Postgres) stays as-is.
This document covers the free mode that runs the chat without a Node server:
the front-end on Vercel talks straight to Supabase.

## What exists
- Project: `clnapdyhlynkdspyttxq` (org `random-egy`, region Europe, plan FREE)
- URL: `https://clnapdyhlynkdspyttxq.supabase.co`
- Publishable key: `sb_publishable_3G802ywy5gem22BZvcd6Zw_ciVxS4Bi` (public by design)
- Schema: `database/supabase/001_realtime_chat.sql` (applied 2026-12-29)
- Anonymous sign-ins: enabled
- DB password: vault item "Supabase (Ahmed) - random-egy db" (never in the repo)

## Pieces
| Need | Implementation |
| --- | --- |
| identity | `auth.signInAnonymously()` per browser |
| matching | `chat_join_queue()` - atomic claim with `FOR UPDATE SKIP LOCKED`, never self, never blocked, never somebody already in a room |
| Next | `chat_next()` - ends the room, re-queues |
| Disconnect | `chat_disconnect()` |
| messages | Realtime broadcast on topic `room:<id>` (nothing stored) |
| report | `chat_report(reason, note, excerpt)` - last 10 messages, deleted after 24h |
| block | `chat_block()` - pair never matched again |
| content filter | `chat_text_blocked(text)` (same rules as the Node build) |
| kill switch | `chat_admin_kill(token, user)` - token stored as a sha256 hash in `chat_admin` |
| retention | `chat_purge_reports()` on an hourly pg_cron job |

## Free-tier limits (honest numbers)
- 200 concurrent Realtime connections, 2M Realtime messages/month
- project pauses after 7 days with no activity (a visit wakes it)
- one free project per organisation

## Wiring the front-end
`frontend/public/supabase-chat.js` is the transport. In `config.js` set:

```js
window.__CHAT_BACKEND__ = '';            // unused in supabase mode
window.__CHAT_STAGE__ = 'supabase';
window.__SUPABASE_URL__ = 'https://clnapdyhlynkdspyttxq.supabase.co';
window.__SUPABASE_KEY__ = 'sb_publishable_...';
```

## Verified
2026-12-29, against the live project: two anonymous users matched into one room,
re-join returned the same room (no double match), report stored with the target
user, block recorded and the blocker re-queued, disconnect cleared the room,
and the filter answered MINOR_SAFETY for the test string and null for a clean one.
