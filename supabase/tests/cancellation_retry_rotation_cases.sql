-- Only on the disposable rehearsal database. Do not depend on the initial turn.
begin;
grant still_qa_sandbox_owner to postgres;
truncate private.pending_subscription_cancellations;
do $$
declare
 lane text;
 batch jsonb;
 first_id text;
 seen jsonb;
begin
 if public.production_pending_subscription_cancellations()<>'[]'::jsonb
  or public.qa_sandbox_pending_subscription_cancellations()<>'[]'::jsonb then raise exception 'nonempty reader'; end if;

 -- Tied timestamps, two full pages of failing work and three immediate stops.
 insert into private.pending_subscription_cancellations(environment,subscription_id,immediate,created_at)
 select env,'sub_'||env||lpad(i::text,3,'0'),i>100,now()-interval '2 days'
 from (values ('production'),('sandbox')) t(env),generate_series(1,103) i;
 foreach lane in array array['production','sandbox'] loop
  seen:='[]';
  for turn in 1..4 loop
   batch:=case when lane='production' then public.production_pending_subscription_cancellations()
                else public.qa_sandbox_pending_subscription_cancellations() end;
   if jsonb_array_length(batch) not in (3,50) then raise exception 'unexpected retry batch size'; end if;
   if turn=1 then first_id:=batch->0->>'subscription_id'; end if;
   if turn<=3 then seen:=seen||batch;
   elsif batch->0->>'subscription_id'=first_id then raise exception 'same first request next sweep'; end if;
  end loop;
  if jsonb_array_length(seen)<>103 or exists(
   select from private.pending_subscription_cancellations q where environment=lane and
    not seen @> jsonb_build_array(jsonb_build_object('subscription_id',q.subscription_id,'immediate',q.immediate))
  ) then raise exception 'skipped, duplicate or cross-environment retry'; end if;
 end loop;
 if (select overdue from still_lifecycle.cancellation_watch) is distinct from 103
  or (select count(*) from private.pending_subscription_cancellations where created_at=now()-interval '2 days')<>206
  then raise exception 'reader consumed or reset pending work'; end if;
 if public.production_confirm_subscription_cancellation('sub_sandbox103',true)
  or public.qa_sandbox_confirm_subscription_cancellation('sub_sandbox103',false)
  then raise exception 'accepted wrong lane or stale acknowledgement'; end if;
 if not public.qa_sandbox_confirm_subscription_cancellation('sub_sandbox103',true)
  then raise exception 'matching acknowledgement failed'; end if;
 if public.qa_sandbox_confirm_subscription_cancellation('sub_sandbox103',true)
  then raise exception 'acknowledged twice'; end if;
end;
$$;
rollback;
