-- a queued client must prove it is alive: the page re-joins every 1.5s, which refreshes joined_at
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

  select id into room from chat_rooms
   where ended_at is null and (user_a = me or user_b = me)
   order by created_at desc limit 1;
  if room is not null then
    return jsonb_build_object('ok', true, 'roomId', room, 'state', 'chatting');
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
    return jsonb_build_object('ok', true, 'state', 'queued');
  end if;

  delete from chat_queue where user_id in (me, partner);
  insert into chat_rooms (user_a, user_b) values (me, partner) returning id into room;
  return jsonb_build_object('ok', true, 'state', 'chatting', 'roomId', room, 'partnerId', partner);
end;
$$;

delete from chat_queue;
update chat_rooms set ended_at = now(), end_reason = 'stale' where ended_at is null;
