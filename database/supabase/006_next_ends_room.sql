-- "Next" must end the current session and queue for a new partner.
-- chat_join_queue alone returns the open room, so pressing Next used to do nothing.
create or replace function public.chat_next()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  me uuid := auth.uid();
  ended uuid;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  update chat_rooms
     set ended_at = now(), end_reason = 'next'
   where ended_at is null and (user_a = me or user_b = me)
   returning id into ended;

  if ended is not null then
    perform chat_try_match_pair();
  end if;

  return chat_join_queue();
end;
$fn$;

grant execute on function public.chat_next() to authenticated, anon;
