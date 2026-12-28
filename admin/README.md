# admin/ - phase 3

The admin dashboard arrives in phase 3, as specified:

- live counters: online users, active chats, waiting users, daily connections
- per-instance health and CPU/RAM usage
- reports and bans (`reports`, `bans` tables plus moderation actions)
- performance statistics and incident history

The data it needs already exists: `/metrics` per instance, `chat_sessions` and
`users` in PostgreSQL. Phase 3 adds authentication for operators, the moderation
tables and the dashboard itself.
