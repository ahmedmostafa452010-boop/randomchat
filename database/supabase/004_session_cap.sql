-- Random EGY: 30 minute session cap, waiting list with a real estimate, and
-- immediate matching into a freed slot.
-- Applied on top of 001/002/003.

-- ---------- the cap ----------
alter table public.chat_rooms add column if not exists expires_at timestamptz;
update public.chat_rooms set expires_at = created_at + interval '30 minutes' where expires_at is null;
alter table public.chat_rooms alter column expires_at set default (now() + interval '30 minutes');

-- ---------- helpers ----------
-- Ends a room (any reason) and immediately tries to match the two people at
-- the front of the waiting list into the freed slot.
create or replace function public.chat_end_room(p_room uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update chat_rooms
     set ended_at = coalesce(ended_at, now()), end_reason = coalesce(end_reason, p_reason)
   where id = p_room and ended_at is null;
  perform chat_try_match_pair();
end;
$$;

-- Ends every room past its 30 minute cap. Called on every poll, so a stale tab
-- cannot hold a partner beyond the cap.
create or replace function public.chat_reap_expired()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare n int;
begin
  with expired as (
    update chat_rooms
       set ended_at = now(), end_reason = 'timeout'
     where ended_at is null and expires_at <= now()
     returning id
  )
  select count(*) into n from expired;
  if n > 0 then
    perform chat_try_match_pair();
  end if;
  return n;
end;
$$;

-- Matches the two oldest live waiting users, atomically. The advisory lock makes
-- sure two sessions ending at the same moment cannot hand the same person two rooms.
create or replace function public.chat_try_match_pair()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a uuid; b uuid; room uuid;
begin
  perform pg_advisory_xact_lock(918273645);

  select q.user_id into a
    from chat_queue q
   where q.joined_at > now() - interval '20 seconds'
     and not exists (select 1 from chat_rooms r where r.ended_at is null and (r.user_a = q.user_id or r.user_b = q.user_id))
   order by q.joined_at
   limit 1;

  if a is null then
    return jsonb_build_object('matched', false);
  end if;

  select q.user_id into b
    from chat_queue q
   where q.user_id <> a
     and q.joined_at > now() - interval '20 seconds'
     and not exists (select 1 from chat_rooms r where r.ended_at is null and (r.user_a = q.user_id or r.user_b = q.user_id))
     and not exists (select 1 from chat_blocks bl where (bl.user_id = a and bl.blocked_id = q.user_id)
                                                     or (bl.user_id = q.user_id and bl.blocked_id = a))
   order by q.joined_at
   limit 1;

  if b is null then
    return jsonb_build_object('matched', false);
  end if;

  delete from chat_queue where user_id in (a, b);
  insert into chat_rooms (user_a, user_b) values (a, b) returning id into room;
  return jsonb_build_object('matched', true, 'roomId', room, 'userA', a, 'userB', b);
end;
$$;

-- ---------- the waiting list ----------
create or replace function public.chat_wait_info()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  pos int;
  next_free int;
begin
  select count(*) + 1 into pos
    from chat_queue q
   where q.joined_at > now() - interval '20 seconds'
     and q.joined_at < (select coalesce(min(joined_at), now()) from chat_queue where user_id = me);

  select coalesce(least(0, 0)::int, 0) into next_free;

  select greatest(0, floor(extract(epoch from (min(expires_at) - now()))))::int into next_free
    from chat_rooms where ended_at is null;

  return jsonb_build_object(
    'position', coalesce(pos, 1),
    'nextFreeSeconds', coalesce(next_free, 0),
    'openRooms', (select count(*) from chat_rooms where ended_at is null),
    'waiting', (select count(*) from chat_queue where joined_at > now() - interval '20 seconds')
  );
end;
$$;

-- ---------- join / next / disconnect / block ----------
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
  left_s int;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  perform chat_reap_expired();

  select r.id, case when r.user_a = me then r.user_b else r.user_a end,
         greatest(0, floor(extract(epoch from (r.expires_at - now()))))::int
    into room, partner, left_s
    from chat_rooms r
   where r.ended_at is null and (r.user_a = me or r.user_b = me)
   order by r.created_at desc limit 1;
  if room is not null then
    return jsonb_build_object('ok', true, 'roomId', room, 'partnerId', partner,
                              'state', 'chatting', 'remainingSeconds', left_s);
  end if;

  select q.user_id into partner
    from chat_queue q
   where q.user_id <> me
     and q.joined_at > now() - interval '20 seconds'
     and not exists (select 1 from chat_blocks b where (b.user_id = me and b.blocked_id = q.user_id)
                                                      or (b.user_id = q.user_id and b.blocked_id = me))
     and not exists (select 1 from chat_rooms r where r.ended_at is null and (r.user_a = q.user_id or r.user_b = q.user_id))
   order by q.joined_at
   for update skip locked
   limit 1;

  if partner is null then
    insert into chat_queue (user_id, joined_at) values (me, now())
      on conflict (user_id) do update set joined_at = now();
    return jsonb_build_object('ok', true, 'state', 'queued') || chat_wait_info();
  end if;

  delete from chat_queue where user_id in (me, partner);
  insert into chat_rooms (user_a, user_b) values (me, partner) returning id into room;
  return jsonb_build_object('ok', true, 'state', 'chatting', 'roomId', room, 'partnerId', partner,
                            'remainingSeconds', 1800);
end;
$$;

create or replace function public.chat_session_status()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid; partner uuid; left_s int; ended text;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  perform chat_reap_expired();

  select r.id, case when r.user_a = me then r.user_b else r.user_a end,
         greatest(0, floor(extract(epoch from (r.expires_at - now()))))::int, r.end_reason
    into room, partner, left_s, ended
    from chat_rooms r
   where r.user_a = me or r.user_b = me
   order by r.created_at desc limit 1;

  if room is not null and left_s > 0 and (select ended_at is null from chat_rooms where id = room) then
    return jsonb_build_object('ok', true, 'state', 'chatting', 'roomId', room,
                              'partnerId', partner, 'remainingSeconds', left_s);
  end if;

  return jsonb_build_object('ok', true, 'state', 'idle', 'lastEndReason', ended);
end;
$$;

create or replace function public.chat_next()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  room uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  select id into room from chat_rooms
   where ended_at is null and (user_a = me or user_b = me) order by created_at desc limit 1;
  if room is not null then
    perform chat_end_room(room, 'next');
  end if;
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
  room uuid; partner uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;
  select id, case when user_a = me then user_b else user_a end into room, partner
    from chat_rooms where ended_at is null and (user_a = me or user_b = me)
    order by created_at desc limit 1;
  if room is not null then
    perform chat_end_room(room, 'disconnect');
  end if;
  delete from chat_queue where user_id = me;
  return jsonb_build_object('ok', true, 'roomId', room, 'partnerId', partner);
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
  room uuid; partner uuid;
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
  perform chat_end_room(room, 'block');
  delete from chat_queue where user_id = me;
  return jsonb_build_object('ok', true, 'roomId', room, 'blockedId', partner);
end;
$$;

-- purge keeps the housekeeping honest too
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
  delete from chat_queue where joined_at < now() - interval '20 seconds';
  update chat_rooms set ended_at = now(), end_reason = 'timeout'
   where ended_at is null and expires_at <= now();
  return removed;
end;
$$;
