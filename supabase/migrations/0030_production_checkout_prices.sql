-- Record the Stripe Price each production checkout was created with, so the live Price can change
-- while checkouts are open. Additive: two new private tables and six new server RPCs. No existing
-- table, row or function changes; the released checkout code keeps its exact replies until the new
-- functions deploy. An operation created before this migration has no recorded Price; the server
-- then accepts only its active or a listed retired Price for it. Its configuration fingerprint is
-- the legacy one, which the new server moves to the current fingerprint (adopt, below) while the
-- legacy one still matches, so it stays resolvable after the first Price switch.
-- Deploy through the reviewed protected migration operation only.
begin;
set local lock_timeout='5s';
do $$ begin
 if current_user<>'postgres' or session_user<>'postgres'
  or exists(select 1 from pg_catalog.pg_roles where rolname=current_user and rolsuper)
  or to_regclass('private.production_purchase_operations') is null
  or to_regprocedure('public.production_claim_checkout_creation(uuid,uuid,text,text,text)') is null
  or to_regprocedure('public.production_claim_checkout_with_analytics(uuid,uuid,text,text,text,text)') is null then
  raise exception 'ordinary production migration operator and the production checkout ledger required';
 end if;
end $$;

-- One row per claimed operation, written in the transaction that wins the creation claim and never
-- changed afterwards. Currency is fixed to USD, the only currency the purchase path supports.
create table private.production_checkout_prices (
 operation_id uuid primary key references private.production_purchase_operations(operation_id) on delete cascade,
 price_id text not null check(price_id ~ '^price_[A-Za-z0-9]{1,200}$'),
 amount_minor bigint not null check(amount_minor>0 and amount_minor<=100000000),
 currency text not null check(currency='usd'),
 recorded_at timestamptz not null default clock_timestamp()
);
alter table private.production_checkout_prices enable row level security;
revoke all on private.production_checkout_prices from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;

create function private.production_checkout_price(p_operation uuid) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 return (select jsonb_build_object('price_id',p.price_id,'amount_minor',p.amount_minor,'currency',p.currency)
  from private.production_checkout_prices p where p.operation_id=p_operation);
end;
$$;

-- Like production_prepare_checkout_operation, but an existing unresolved operation may carry any of
-- the accepted configuration fingerprints (the current one and, while moving to recorded Prices,
-- the legacy one). A new operation always gets the current fingerprint.
create function public.production_prepare_checkout_operation_accepting(p_operation uuid,p_holder uuid,p_configuration_hash text,p_accepted_hashes text[],p_surface text,p_build text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 perform private.production_checkout_session();
 perform private.production_checkout_admission(p_surface,p_build);
 perform private.production_checkout_account(p_holder,true);
 if p_operation is null or p_configuration_hash is null or p_configuration_hash !~ '^[0-9a-f]{64}$'
  or p_accepted_hashes is null or cardinality(p_accepted_hashes) not between 1 and 4
  or not (p_configuration_hash=any(p_accepted_hashes))
  or exists(select 1 from unnest(p_accepted_hashes) h where h is null or h !~ '^[0-9a-f]{64}$') then
  raise exception 'invalid production checkout scope';
 end if;
 select * into stored from private.production_purchase_operations where operation_id=p_operation for update;
 if found then
  if stored.holder is distinct from p_holder or not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'checkout retry changed'; end if;
  return jsonb_build_object('operation',to_jsonb(stored),'price',private.production_checkout_price(stored.operation_id));
 end if;
 select * into stored from private.production_purchase_operations where holder=p_holder and status not in ('refunded','closed_unpaid') for update;
 if found then
  if not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'unresolved checkout configuration changed'; end if;
  -- Lost acknowledgement recovers the same immutable attempt.
  return jsonb_build_object('operation',to_jsonb(stored),'price',private.production_checkout_price(stored.operation_id));
 end if;
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash)
  values(p_operation,p_holder,p_configuration_hash) returning * into stored;
 return jsonb_build_object('operation',to_jsonb(stored),'price',null);
end;
$$;

-- The creation claim (with or without analytics attribution) and, only when this call wins it, the
-- Price the Session will be created with, in one transaction. A lost claim returns the Price
-- recorded by the winner, or null for an operation claimed before Prices were recorded.
create function public.production_claim_priced_checkout(p_operation uuid,p_holder uuid,p_configuration_hash text,p_surface text,p_build text,p_price_id text,p_amount_minor bigint,p_currency text,p_origin text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare claim jsonb;
begin
 perform private.production_checkout_session();
 if p_price_id is null or p_price_id !~ '^price_[A-Za-z0-9]{1,200}$' or p_amount_minor is null or p_amount_minor<=0
  or p_amount_minor>100000000 or p_currency is distinct from 'usd' then
  raise exception 'invalid production checkout price';
 end if;
 if p_origin is null then
  claim:=public.production_claim_checkout_creation(p_operation,p_holder,p_configuration_hash,p_surface,p_build);
 else
  claim:=public.production_claim_checkout_with_analytics(p_operation,p_holder,p_configuration_hash,p_surface,p_build,p_origin);
 end if;
 if claim->>'claimed'='true' then
  insert into private.production_checkout_prices(operation_id,price_id,amount_minor,currency)
   values(p_operation,p_price_id,p_amount_minor,p_currency);
 end if;
 return claim||jsonb_build_object('price',private.production_checkout_price(p_operation));
end;
$$;

create function public.production_read_priced_checkout_operation(p_operation uuid,p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 return (select jsonb_build_object('operation',to_jsonb(o),'price',private.production_checkout_price(o.operation_id))
  from private.production_purchase_operations o where o.operation_id=p_operation and o.holder=p_holder);
end;
$$;

-- One row per adoption sweep pairing: the current configuration fingerprint and the legacy
-- fingerprint the server computed from the same configuration. A row means every operation that
-- carried that legacy fingerprint when the sweep ran was moved to the current one. A Price switch
-- changes the legacy fingerprint, so an operation the old code wrote on a recorded legacy fingerprint
-- after the last sweep would be stranded by it: the purchase-secrets rotation refuses a switch while
-- no sweep has ever run or any unresolved operation still carries a recorded legacy fingerprint
-- (sql/purchase-unadopted-operations.sql). Rows stranded earlier on other fingerprints do not count.
create table private.production_checkout_bindings (
 configuration_hash text not null check(configuration_hash ~ '^[0-9a-f]{64}$'),
 legacy_hash text not null check(legacy_hash ~ '^[0-9a-f]{64}$'),
 adopted_at timestamptz not null default clock_timestamp(),
 primary key(configuration_hash,legacy_hash)
);
alter table private.production_checkout_bindings enable row level security;
revoke all on private.production_checkout_bindings from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;

-- Moves every operation carrying the legacy fingerprint (computed by the server from the CURRENT
-- configuration, so it matches only while no Price setting has changed since the old code created
-- it) to the current one, and records the pair as adopted. Only the fingerprint changes:
-- holder, Session, status and payment stay as they are, and the status trigger does not fire. An
-- adopted fingerprint can never be named as legacy, so nothing is ever moved back.
create function public.production_adopt_checkout_binding(p_current text,p_legacy text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare moved bigint;
begin
 perform private.production_checkout_session();
 if p_current is null or p_current !~ '^[0-9a-f]{64}$' or p_legacy is null or p_legacy !~ '^[0-9a-f]{64}$' or p_current=p_legacy
  or exists(select 1 from private.production_checkout_bindings b where b.configuration_hash=p_legacy) then
  raise exception 'invalid production checkout binding';
 end if;
 -- A sweep must never hold up a checkout or an account deletion: give up quickly on a busy row (the
 -- server retries later). The limit is below deadlock_timeout (1s), so a sweep waiting on a row gives
 -- up before deadlock detection could pick the other transaction as the victim. Rows are locked in one
 -- fixed order so concurrent sweeps cannot deadlock each other.
 perform pg_catalog.set_config('lock_timeout','500ms',true);
 insert into private.production_checkout_bindings(configuration_hash,legacy_hash) values(p_current,p_legacy) on conflict do nothing;
 with locked as (
  select operation_id from private.production_purchase_operations where configuration_hash=p_legacy order by operation_id for update
 )
 update private.production_purchase_operations o set configuration_hash=p_current from locked where o.operation_id=locked.operation_id;
 get diagnostics moved=row_count;
 return jsonb_build_object('moved',moved);
end;
$$;

-- Closes a claimed operation whose Session was never created (for example, Stripe refused the one
-- creation request). Without it such a claim stays unresolved forever and the holder can never buy
-- again, because a claim is never released for another POST. The caller must first prove from a
-- complete Stripe list for the operation's creation window that no Session exists for it; SQL adds
-- the facts it can check: no Session is bound, nothing is paid, the claim is old enough that no
-- creation can still be in flight (the server POSTs only within two minutes of the claim), and the
-- status is unresolved.
-- Closing frees the holder's one open checkout. Nothing else changes and no access follows.
create function public.production_close_unstarted_checkout(p_operation uuid,p_holder uuid,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 select * into stored from private.production_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unknown production checkout configuration'; end if;
 if stored.status='closed_unpaid' and stored.stripe_session_id is null then
  return jsonb_build_object('operation',to_jsonb(stored),'price',private.production_checkout_price(stored.operation_id));
 end if;
 if stored.stripe_session_id is not null or stored.paid_at is not null or stored.creation_started_at is null
  or stored.creation_started_at>clock_timestamp()-interval '10 minutes' or stored.status not in ('prepared','recovery_required') then
  raise exception 'production checkout operation is not unstarted';
 end if;
 update private.production_purchase_operations set status='closed_unpaid',updated_at=clock_timestamp()
  where operation_id=p_operation returning * into stored;
 return jsonb_build_object('operation',to_jsonb(stored),'price',private.production_checkout_price(stored.operation_id));
end;
$$;

revoke all on function private.production_checkout_price(uuid) from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
revoke all on function public.production_prepare_checkout_operation_accepting(uuid,uuid,text,text[],text,text) from public,anon,authenticated,service_role,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_prepare_checkout_operation_accepting(uuid,uuid,text,text[],text,text) to still_entitlement_writer;
revoke all on function public.production_claim_priced_checkout(uuid,uuid,text,text,text,text,bigint,text,text) from public,anon,authenticated,service_role,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_claim_priced_checkout(uuid,uuid,text,text,text,text,bigint,text,text) to still_entitlement_writer;
revoke all on function public.production_read_priced_checkout_operation(uuid,uuid) from public,anon,authenticated,service_role,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_read_priced_checkout_operation(uuid,uuid) to still_entitlement_writer;
revoke all on function public.production_adopt_checkout_binding(text,text) from public,anon,authenticated,service_role,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_adopt_checkout_binding(text,text) to still_entitlement_writer;
revoke all on function public.production_close_unstarted_checkout(uuid,uuid,text) from public,anon,authenticated,service_role,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_close_unstarted_checkout(uuid,uuid,text) to still_entitlement_writer;
commit;
