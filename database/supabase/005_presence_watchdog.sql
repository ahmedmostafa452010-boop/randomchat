-- Presence + watchdog: a matched session ends when the server says so, and a
-- user whose partner vanished is released instead of sitting in a dead room.

alter table chat_rooms add column if not exists heartbeat_a timestamptz not null default now();
alter table chat_rooms add column if not exists heartbeat_b timestamptz not null default now();

-- Reap: expired by the 30 minute cap, or both sides silent for 90 seconds.
create or replace function public.chat_reap_expired()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare n int;
begin
  with expired as (
    update chat_rooms
       set ended_at = now(),
           end_reason = case when expires_at <= now() then 'timeout' else 'stale' end
     where ended_at is null
       and (expires_at <= now()
            or (heartbeat_a < now() - interval '90 seconds'
                and heartbeat_b < now() - interval '90 seconds'))
     returning id
  )
  select count(*) into n from expired;
  if n > 0 then
    perform chat_try_match_pair();
  end if;
  return n;
end;
$fn$;

-- Status: records the caller's heartbeat, releases the caller when the partner
-- has been silent for 45 seconds, and returns the server's remaining seconds.
create or replace function public.chat_session_status()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  me uuid := auth.uid();
  room uuid; partner uuid; left_s int; ended text; ended_at timestamptz; partner_hb timestamptz;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  perform chat_reap_expired();

  select r.id,
         case when r.user_a = me then r.user_b else r.user_a end,
         greatest(0, floor(extract(epoch from (r.expires_at - now()))))::int,
         r.end_reason,
         r.ended_at,
         case when r.user_a = me then r.heartbeat_b else r.heartbeat_a end
    into room, partner, left_s, ended, ended_at, partner_hb
    from chat_rooms r
   where r.user_a = me or r.user_b = me
   order by r.created_at desc limit 1;

  if room is null then
    return jsonb_build_object('ok', true, 'state', 'idle', 'lastEndReason', null);
  end if;

  if ended_at is null then
    update chat_rooms
       set heartbeat_a = case when user_a = me then now() else heartbeat_a end,
           heartbeat_b = case when user_b = me then now() else heartbeat_b end
     where id = room;

    if partner_hb is not null and partner_hb < now() - interval '45 seconds' then
      update chat_rooms set ended_at = now(), end_reason = 'partner_lost'
       where id = room and ended_at is null;
      perform chat_try_match_pair();
      return jsonb_build_object('ok', true, 'state', 'idle', 'lastEndReason', 'partner_lost');
    end if;

    if left_s > 0 then
      return jsonb_build_object('ok', true, 'state', 'chatting', 'roomId', room,
                                'partnerId', partner, 'remainingSeconds', left_s);
    end if;
  end if;

  return jsonb_build_object('ok', true, 'state', 'idle', 'lastEndReason', ended);
end;
$fn$;
