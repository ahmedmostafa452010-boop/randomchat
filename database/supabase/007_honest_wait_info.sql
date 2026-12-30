-- Honest waiting estimate: never claim "now" when there is nothing running.
--   alone     - no open session and nobody else in the queue
--   searching - no open session, but someone else is waiting with us
--   sessions  - sessions are running; nextFreeSeconds is the real nearest free time
create or replace function public.chat_wait_info()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  pos int;
  next_free int;
  open_rooms int;
  waiting_now int;
  est text;
begin
  select count(*) + 1 into pos
    from chat_queue q
   where q.joined_at > now() - interval '20 seconds'
     and q.joined_at < (select coalesce(min(joined_at), now()) from chat_queue where user_id = me);

  select count(*) into open_rooms from chat_rooms where ended_at is null;
  select count(*) into waiting_now from chat_queue where joined_at > now() - interval '20 seconds';

  if open_rooms > 0 then
    select greatest(0, floor(extract(epoch from (min(expires_at) - now()))))::int into next_free
      from chat_rooms where ended_at is null;
    est := 'sessions';
  else
    next_free := null;
    est := case when waiting_now > 1 then 'searching' else 'alone' end;
  end if;

  return jsonb_build_object(
    'position', coalesce(pos, 1),
    'nextFreeSeconds', next_free,
    'openRooms', open_rooms,
    'waiting', waiting_now,
    'estimate', est
  );
end;
$function$;
