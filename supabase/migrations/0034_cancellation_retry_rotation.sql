-- A failed first page must not hide newer cancellations. Each lane gets its own
-- turn counter. It contains no billing identifiers and never locks a queue row.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog,pg_temp;
do $$
begin
 if current_user<>'postgres' or session_user<>'postgres'
  or not exists(select from pg_roles where rolname=current_user and not rolsuper and rolcreaterole)
  or current_setting('server_version_num')::int<170000
  or not exists(select from pg_proc where oid=to_regprocedure('public.production_pending_subscription_cancellations()')
   and proowner='postgres'::regrole and md5(prosrc)='9aac70315cd917e7255e1e3124098c4b')
  or not exists(select from pg_proc where oid=to_regprocedure('public.qa_sandbox_pending_subscription_cancellations()')
   and proowner='still_qa_sandbox_owner'::regrole and md5(prosrc)='da1dac9c1f5ce1c8e79a58c5cd7dc1f7') then
  raise exception 'expected original cancellation readers and ordinary PostgreSQL 17 operator';
 end if;
end;
$$;

create sequence private.production_cancellation_turn;
create sequence private.qa_sandbox_cancellation_turn;
revoke all on sequence private.production_cancellation_turn,private.qa_sandbox_cancellation_turn
 from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_owner,still_qa_sandbox_writer;
grant usage on sequence private.qa_sandbox_cancellation_turn to still_qa_sandbox_owner;

-- Page through the same ordered snapshot in batches of 50. Rotate the first
-- request in each page on every sweep, so a worker timing out mid-batch cannot
-- indefinitely skip the tail. Only a matching Stripe acknowledgement removes work.
create function private.cancellation_retry_batch(p_environment text,p_turn bigint) returns jsonb
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
 with numbered as (
  select subscription_id,immediate,row_number() over(order by created_at,subscription_id)-1 as pos,
   (count(*) over()+49)/50 as pages
  from private.pending_subscription_cancellations where environment=p_environment
 ), batch as (
  select subscription_id,immediate,pos%50 as slot,p_turn/pages as sweep,count(*) over() as batch_size
  from numbered where pos/50=p_turn%pages
 )
 select coalesce(jsonb_agg(jsonb_build_object('subscription_id',subscription_id,'immediate',immediate)
   order by (slot+batch_size-sweep%batch_size)%batch_size),'[]'::jsonb) from batch
$$;
revoke all on function private.cancellation_retry_batch(text,bigint)
 from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_owner,still_qa_sandbox_writer;
grant execute on function private.cancellation_retry_batch(text,bigint) to still_qa_sandbox_owner;

-- nextval assigns concurrent readers distinct turns. Rollback can skip a turn,
-- but cannot lose an intent, weaken an immediate stop or reset its alarm clock.
create or replace function public.production_pending_subscription_cancellations() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 return private.cancellation_retry_batch('production',nextval('private.production_cancellation_turn')-1);
end;
$$;
grant still_qa_sandbox_owner to postgres;
create or replace function public.qa_sandbox_pending_subscription_cancellations() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 return private.cancellation_retry_batch('sandbox',nextval('private.qa_sandbox_cancellation_turn')-1);
end;
$$;
revoke still_qa_sandbox_owner from postgres;
commit;
