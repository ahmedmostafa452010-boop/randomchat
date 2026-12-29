-- Random EGY - Supabase realtime mode (free tier).
-- Matching, presence and messaging without a Node server.
-- Apply with the Supabase SQL editor (or `supabase db push`).

create extension if not exists pgcrypto;

-- ---------- tables ----------
create table if not exists public.chat_queue (
  user_id    uuid primary key,
  joined_at  timestamptz not null default now()
);

create table if not exists public.chat_rooms (
  id          uuid primary key default gen_random_uuid(),
  user_a      uuid not null,
  user_b      uuid not null,
  created_at  timestamptz not null default now(),
  ended_at    timestamptz,
  end_reason  text,
  constraint chat_rooms_pair check (user_a <> user_b)
);
create index if not exists chat_rooms_open_idx on public.chat_rooms (user_a, user_b) where ended_at is null;

create table if not exists public.chat_blocks (
  user_id    uuid not null,
  blocked_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (user_id, blocked_id)
);

-- Reports keep the reason plus the last few messages of the session, deleted after 24h.
create table if not exists public.chat_reports (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid,
  reporter_id uuid not null,
  target_id   uuid,
  reason      text not null,
  note        text,
  excerpt     jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists chat_reports_created_idx on public.chat_reports (created_at);

create table if not exists public.chat_admin (
  id    int primary key default 1,
  token_hash text not null
);

-- ---------- row level security ----------
alter table public.chat_queue   enable row level security;
alter table public.chat_rooms   enable row level security;
alter table public.chat_blocks  enable row level security;
alter table public.chat_reports enable row level security;
alter table public.chat_admin   enable row level security;

-- no direct table access for clients: everything goes through the functions below
drop policy if exists chat_queue_none on public.chat_queue;
drop policy if exists chat_rooms_none on public.chat_rooms;
drop policy if exists chat_blocks_none on public.chat_blocks;
drop policy if exists chat_reports_none on public.chat_reports;

-- ---------- content filter (same rules as the Node build) ----------
create or replace function public.chat_text_blocked(p_text text)
returns text
language plpgsql
immutable
as $$
declare
  t text;
begin
  if p_text is null or length(btrim(p_text)) = 0 then
    return 'EMPTY_MESSAGE';
  end if;
  if length(p_text) > 2000 then
    return 'MESSAGE_TOO_LONG';
  end if;
  -- normalise common obfuscation before matching
  t := lower(p_text);
  t := translate(t, '013457@$', 'oieastas');
  t := regexp_replace(t, '[^a-z0-9\u0600-\u06FF]+', ' ', 'g');
  if t ~ '(^| )(child|children|kid|kids|minor|minors|underage|teen|teenager|loli|shota|قاصر|قاصرة|اطفال|أطفال|طفل|طفلة)( |$)' then
    return 'MINOR_SAFETY';
  end if;
  if t ~ '(^| )(sex|sexting|nude|nudes|naked|porn|xxx|سكس|عريان|عارية|جنس)( |$)' then
    return 'SEXUAL_CONTENT';
  end if;
  return null;
end;
$$;

-- ---------- matching ----------
-- Join the queue and, if somebody is waiting, take them atomically.
create or replace function public.chat_join_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  partner uuid;
  room uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  -- already in a room? hand it back instead of matching twice
  select id into room from chat_rooms
   where ended_at is null and (user_a = me or user_b = me)
   order by created_at desc limit 1;
  if room is not null then
    return jsonb_build_object('ok', true, 'roomId', room, 'state', 'chatting');
  end if;

  -- claim a waiting stranger: never myself, never somebody I blocked or who blocked me
  select q.user_id into partner
    from chat_queue q
   where q.user_id <> me
     and not exists (select 1 from chat_blocks b where (b.user_id = me and b.blocked_id = q.user_id)
                                                      or (b.user_id = q.user_id and b.blocked_id = me))
     and not exists (select 1 from chat_rooms r where r.ended_at is null and (r.user_a = q.user_id or r.user_b = q.user_id))
   order by q.joined_at
   for update skip locked
   limit 1;

  if partner is null then
    insert into chat_queue (user_id) values (me) on conflict (user_id) do nothing;
    return jsonb_build_object('ok', true, 'state', 'queued');
  end if;

  delete from chat_queue where user_id in (me, partner);
  insert into chat_rooms (user_a, user_b) values (me, partner) returning id into room;
  return jsonb_build_object('ok', true, 'state', 'chatting', 'roomId', room, 'partnerId', partner);
end;
$$;

-- Leave the current room and immediately look for another partner.
create or replace function public.chat_next()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  update chat_rooms set ended_at = now(), end_reason = 'next'
   where ended_at is null and (user_a = me or user_b = me);
  delete from chat_queue where user_id = me;
  return chat_join_queue();
end;
$$;

create or replace function public.chat_disconnect()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid;
  partner uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  update chat_rooms set ended_at = now(), end_reason = 'disconnect'
   where ended_at is null and (user_a = me or user_b = me)
   returning id, case when user_a = me then user_b else user_a end into room, partner;
  delete from chat_queue where user_id = me;
  return jsonb_build_object('ok', true, 'roomId', room, 'partnerId', partner);
end;
$$;

-- ---------- moderation ----------
create or replace function public.chat_report(p_reason text, p_note text default null, p_excerpt jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid;
  partner uuid;
  rep uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  select id, case when user_a = me then user_b else user_a end into room, partner
    from chat_rooms where ended_at is null and (user_a = me or user_b = me)
    order by created_at desc limit 1;
  if room is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_IN_CHAT');
  end if;
  insert into chat_reports (room_id, reporter_id, target_id, reason, note, excerpt)
  values (room, me, partner, coalesce(p_reason, 'other'), p_note, coalesce(p_excerpt, '[]'::jsonb))
  returning id into rep;
  -- keep only the last 10 excerpt entries, whatever the client sent
  update chat_reports
     set excerpt = coalesce((select jsonb_agg(e) from (
           select e from jsonb_array_elements(excerpt) with ordinality as t(e, ord)
           order by ord desc limit 10) s), '[]'::jsonb)
   where id = rep;
  return jsonb_build_object('ok', true, 'reportId', rep, 'targetId', partner, 'roomId', room);
end;
$$;

create or replace function public.chat_block()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid;
  partner uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  select id, case when user_a = me then user_b else user_a end into room, partner
    from chat_rooms where ended_at is null and (user_a = me or user_b = me)
    order by created_at desc limit 1;
  if room is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_IN_CHAT');
  end if;
  insert into chat_blocks (user_id, blocked_id) values (me, partner) on conflict do nothing;
  update chat_rooms set ended_at = now(), end_reason = 'block' where id = room;
  delete from chat_queue where user_id = me;
  return jsonb_build_object('ok', true, 'roomId', room, 'blockedId', partner);
end;
$$;

-- 24h retention: called by pg_cron (see the schedule below) or the admin purge
create or replace function public.chat_purge_reports()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare removed int;
begin
  delete from chat_reports where created_at < now() - interval '24 hours';
  get diagnostics removed = row_count;
  delete from chat_queue where joined_at < now() - interval '10 minutes';
  delete from chat_rooms where ended_at is null and created_at < now() - interval '2 hours';
  return removed;
end;
$$;

-- admin kill switch: stops a user's session and blocks them from the queue
create or replace function public.chat_admin_kill(p_token text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  ok boolean;
begin
  select exists (
    select 1 from chat_admin where id = 1 and token_hash = encode(digest(p_token, 'sha256'), 'hex')
  ) into ok;
  if not ok then
    return jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  end if;
  update chat_rooms set ended_at = now(), end_reason = 'moderator'
   where ended_at is null and (user_a = p_user or user_b = p_user);
  delete from chat_queue where user_id = p_user;
  return jsonb_build_object('ok', true, 'killed', p_user);
end;
$$;

-- admin token is stored as a hash; set it once with the SQL editor:
--   insert into chat_admin (id, token_hash) values (1, encode(digest('PUT-THE-TOKEN-HERE','sha256'),'hex'))
--   on conflict (id) do update set token_hash = excluded.token_hash;

-- ---------- realtime ----------
-- Messages are broadcast on the room topic "room:<id>"; nothing is stored.
-- Only the two members of an open room may join that topic.
create or replace function public.chat_can_join_room(p_topic text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid;
begin
  if me is null or p_topic is null or p_topic not like 'room:%' then
    return false;
  end if;
  room := substr(p_topic, 6)::uuid;
  return exists (
    select 1 from chat_rooms
     where id = room and ended_at is null and (user_a = me or user_b = me)
  );
exception when others then
  return false;
end;
$$;

-- 24h cleanup every hour
create extension if not exists pg_cron;
select cron.schedule('chat-purge-reports', '7 * * * *', $$select public.chat_purge_reports();$$)
where not exists (select 1 from cron.job where jobname = 'chat-purge-reports');
