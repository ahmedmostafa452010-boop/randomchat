-- 001_init.sql
-- Accounts and chat session records. Message bodies are intentionally not stored:
-- conversations are not persisted without explicit consent.

create extension if not exists pgcrypto;

create table if not exists users (
  id uuid primary key,
  display_name text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  is_banned boolean not null default false,
  banned_at timestamptz,
  ban_reason text,
  constraint users_display_name_len check (display_name is null or char_length(display_name) <= 64)
);

create table if not exists chat_sessions (
  id bigserial primary key,
  room_id text not null unique,
  user_a uuid not null references users (id) on delete cascade,
  user_b uuid not null references users (id) on delete cascade,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text,
  message_count integer not null default 0,
  constraint chat_sessions_distinct_users check (user_a <> user_b)
);

create index if not exists chat_sessions_started_at_idx on chat_sessions (started_at desc);
create index if not exists chat_sessions_user_a_idx on chat_sessions (user_a);
create index if not exists chat_sessions_user_b_idx on chat_sessions (user_b);
create index if not exists chat_sessions_open_idx on chat_sessions (room_id) where ended_at is null;
