-- 002_moderation.sql
-- Reports and blocks. Message excerpts are kept for a short window only and
-- are deleted by the sweeper once expires_at passes.

create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  room_id text not null,
  reporter_id uuid not null,
  reported_id uuid not null,
  reason text not null,
  note text,
  excerpt jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint reports_distinct_users check (reporter_id <> reported_id),
  constraint reports_reason_len check (char_length(reason) <= 40)
);

create index if not exists reports_created_at_idx on reports (created_at desc);
create index if not exists reports_expires_at_idx on reports (expires_at);

create table if not exists blocks (
  blocker_id uuid not null,
  blocked_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (blocker_id, blocked_id),
  constraint blocks_distinct_users check (blocker_id <> blocked_id)
);

create index if not exists blocks_expires_at_idx on blocks (expires_at);
