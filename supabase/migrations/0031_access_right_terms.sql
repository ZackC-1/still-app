-- Extend the existing ledger in place. A dated grant always gets its own provider identity.
begin;
set local lock_timeout='5s';
do $$
begin
 if current_user<>'postgres' or session_user<>'postgres' or current_setting('server_version_num')::integer<170000
  or not exists(select from pg_roles where rolname=current_user and not rolsuper and rolcreaterole)
  or to_regprocedure('private.production_checkout_session()') is null
  or to_regprocedure('private.deactivate_deleted_account_rights()') is null then
  raise exception 'ordinary PostgreSQL 17 migration operator and existing access ledgers required';
 end if;
end;
$$;

-- A constant default backfills every existing right, including detached and refunded purchases.
alter table private.access_rights
 add column term text not null default 'lifetime',
 add column expires_at bigint,
 add column auto_renew boolean,
 add column billing_retry boolean,
 drop constraint access_rights_provider_source_check,
 drop constraint access_rights_provider_product_check,
 add constraint access_rights_provider_source_check check(provider_source in ('revenuecat','apple','still')),
 add constraint access_rights_term_check check(
  (term='lifetime' and provider_source<>'still' and provider_product in ('still_sync','still_pro_v3')
   and expires_at is null and auto_renew is null and billing_retry is null)
  or (term='subscription' and provider_source<>'still' and provider_product in ('still_pro_monthly','still_pro_yearly')
   and expires_at is not null and expires_at between 1 and 9007199254740991 and auto_renew is not null and billing_retry is not null)
  or (term='trial' and provider_source='still' and provider_product='still_pro_v3' and holder is not null
   and expires_at is not null and expires_at=verified_at+2592000000 and auto_renew is null and billing_retry is null)
 );
alter table private.apple_access_observations
 drop constraint apple_access_observations_product_id_check,
 add constraint apple_access_observations_product_id_check check(product_id in ('still_pro_v3','still_pro_monthly','still_pro_yearly'));
create index access_rights_account_terms on private.access_rights(holder,environment,term);
create unique index access_rights_one_trial on private.access_rights(holder,environment) where term='trial';

-- Trial admission and *every* route that attaches a payment take the same transaction lock.
-- No lock on a provider row is needed to decide eligibility. The trial's account and end are fixed.
create function private.protect_access_right_term() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 if tg_op='UPDATE' and (old.term is distinct from new.term
   or (old.term='lifetime' and old.expires_at is distinct from new.expires_at)
   or (old.term='trial' and (old.holder,old.environment,old.provider_key,old.verified_at,old.expires_at)
     is distinct from (new.holder,new.environment,new.provider_key,new.verified_at,new.expires_at))) then
  raise exception 'access term cannot be replaced' using errcode='PT409';
 end if;
 if new.holder is not null and (tg_op='INSERT' or old.holder is distinct from new.holder) then
  perform pg_advisory_xact_lock(hashtextextended('still-access:'||new.environment||':'||new.holder,0));
 end if;
 return new;
end;
$$;
revoke all on function private.protect_access_right_term() from public,anon,authenticated,service_role,
 still_entitlement_writer,still_qa_sandbox_owner,still_qa_sandbox_writer;
create trigger protect_access_right_term before insert or update on private.access_rights
 for each row execute function private.protect_access_right_term();

-- Payment producers hash a canonical period/change identity, not a webhook delivery id. A trial's
-- event key instead comes from its random right UUID, never from its account-derived provider key.
create table private.access_lifecycle_events (
 environment text not null check(environment in ('production','sandbox')),
 event_key text not null check(event_key ~ '^[0-9a-f]{64}$'),
 occurred_at timestamptz not null check(isfinite(occurred_at)),
 channel text not null check(channel in ('still','apple','web')),
 term text not null check(term in ('trial','lifetime','monthly','yearly')),
 kind text not null check(kind in ('trial_started','trial_converted','purchase','renewal','cancellation','expiry','billing_failure','refund')),
 check((term='trial')=(kind in ('trial_started','trial_converted')) and (channel='still')=(kind='trial_started')),
 primary key(environment,event_key,kind)
);
create index access_lifecycle_events_by_time on private.access_lifecycle_events(environment,occurred_at);
-- A lifetime upgrade stops renewal at period end. Deletion escalates a pending stop to immediate.
-- Delete the queue entry only after Stripe confirms the requested cancellation.
create table private.pending_subscription_cancellations (
 environment text not null check(environment in ('production','sandbox')),
 subscription_id text not null check(subscription_id ~ '^sub_[A-Za-z0-9]{1,240}$'),
 immediate boolean not null,
 created_at timestamptz not null default clock_timestamp(),
 primary key(environment,subscription_id)
);
alter table private.access_lifecycle_events enable row level security;
alter table private.pending_subscription_cancellations enable row level security;
revoke all on private.access_lifecycle_events,private.pending_subscription_cancellations
 from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant insert on private.access_lifecycle_events to still_qa_sandbox_owner;
create policy qa_sandbox_owner on private.access_lifecycle_events for insert to still_qa_sandbox_owner
 with check(environment='sandbox');

-- Revocations and link operations preserve eligibility history even after an explicit transfer.
create function private.account_has_right_history(p_holder uuid,p_environment text) returns boolean
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 return exists(select from private.access_rights where holder=p_holder and environment=p_environment)
  or exists(select from private.access_revocations where holder=p_holder and environment=p_environment)
  or exists(select from private.apple_access_link_operations where environment=p_environment
    and (target_holder=p_holder or source_holder=p_holder))
  or exists(select from private.access_transfer_operations where environment=p_environment
    and (source_holder=p_holder or target_holder=p_holder));
end;
$$;

create function private.read_account_rights_core(p_holder uuid,p_environment text) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
 v_now bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 v_rights jsonb;
 v_running boolean;
begin
 -- Keep the original verification clock even on an offline/provider-failure read.
 select coalesce(jsonb_agg(jsonb_build_object(
    'right',right_id,'holder',holder,'revision',ownership_revision,'verified_at',verified_at,
    'provider_source',provider_source,'provider_product',provider_product,'term',term,
    'expires_at',expires_at,'auto_renew',auto_renew,'billing_retry',billing_retry)
    order by case term when 'lifetime' then 1 when 'subscription' then 2 else 3 end, right_id),'[]'::jsonb),
    bool_or(term='trial')
   into v_rights,v_running from private.access_rights
   where holder=p_holder and environment=p_environment and active and (expires_at is null or expires_at>v_now);
 return jsonb_build_object('holder',p_holder,'environment',p_environment,'issuer_time',v_now,'rights',v_rights,
  'trial',case when v_running then 'running' when private.account_has_right_history(p_holder,p_environment) then 'used' else 'never' end);
end;
$$;

create function private.start_account_trial_core(p_holder uuid,p_environment text) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
 v_start bigint;
 v_right uuid;
 v_key text:=encode(sha256(convert_to('["still-trial","'||p_environment||'","'||p_holder||'"]','UTF8')),'hex');
begin
 perform pg_advisory_xact_lock(hashtextextended('still-access:'||p_environment||':'||p_holder,0));
 if private.account_has_right_history(p_holder,p_environment) then
  raise exception 'account trial unavailable' using errcode='PT409';
 end if;
 v_start:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 insert into private.access_rights(environment,provider_key,provider_source,provider_product,holder,term,verified_at,expires_at,active)
  values(p_environment,v_key,'still','still_pro_v3',p_holder,'trial',v_start,v_start+2592000000,true)
  on conflict do nothing returning right_id into v_right;
 if not found then raise exception 'account trial unavailable' using errcode='PT409'; end if;
 insert into private.access_lifecycle_events(environment,event_key,occurred_at,channel,term,kind)
  values(p_environment,encode(sha256(uuid_send(v_right)),'hex'),to_timestamp(v_start/1000.0),'still','trial','trial_started');
 return private.read_account_rights_core(p_holder,p_environment);
end;
$$;

revoke all on function private.account_has_right_history(uuid,text),private.read_account_rights_core(uuid,text),
 private.start_account_trial_core(uuid,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer;
grant execute on function private.account_has_right_history(uuid,text),private.read_account_rights_core(uuid,text),
 private.start_account_trial_core(uuid,text) to still_qa_sandbox_owner;

create function public.start_account_trial(p_holder uuid,p_environment text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 if p_environment is distinct from 'production' or not private.qa_sandbox_confirmed_account(p_holder) then
  raise exception 'confirmed production account required' using errcode='42501';
 end if;
 return private.start_account_trial_core(p_holder,'production');
end;
$$;
create function public.read_account_rights(p_holder uuid,p_environment text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 if p_environment is distinct from 'production' or not private.qa_sandbox_confirmed_account(p_holder) then
  raise exception 'confirmed production account required' using errcode='42501';
 end if;
 return private.read_account_rights_core(p_holder,'production');
end;
$$;
revoke all on function public.start_account_trial(uuid,text),public.read_account_rights(uuid,text)
 from public,anon,authenticated,service_role,still_qa_sandbox_owner,still_qa_sandbox_writer;
grant execute on function public.start_account_trial(uuid,text),public.read_account_rights(uuid,text) to still_entitlement_writer;

create function public.qa_sandbox_start_account_trial(p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_subject(p_holder,true);
 return private.start_account_trial_core(p_holder,'sandbox');
end;
$$;
create function public.qa_sandbox_read_account_rights(p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_subject(p_holder,true);
 return private.read_account_rights_core(p_holder,'sandbox');
end;
$$;
grant still_qa_sandbox_owner to postgres;
grant create on schema public to still_qa_sandbox_owner;
alter function public.qa_sandbox_start_account_trial(uuid) owner to still_qa_sandbox_owner;
alter function public.qa_sandbox_read_account_rights(uuid) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_start_account_trial(uuid),public.qa_sandbox_read_account_rights(uuid)
 from public,anon,authenticated,service_role,still_entitlement_writer;
grant execute on function public.qa_sandbox_start_account_trial(uuid),public.qa_sandbox_read_account_rights(uuid) to still_qa_sandbox_writer;
revoke create on schema public from still_qa_sandbox_owner;
revoke still_qa_sandbox_owner from postgres;

-- Retain 0022's observation lock order and its intentional distinction between account rights
-- and Apple device purchases. The existing BEFORE DELETE trigger invokes this replacement.
create or replace function private.deactivate_deleted_account_rights() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform 1 from private.access_observations where holder=old.id order by environment for update;
 delete from private.access_rights where holder=old.id and term='trial';
 update private.access_rights set active=false,ownership_revision=ownership_revision+1,
  verified_at=floor(extract(epoch from clock_timestamp())*1000)::bigint
  where holder=old.id and active and provider_source='revenuecat';
 return old;
end;
$$;

-- Preserve 0021's lifetime wire format. A schema-1 caller cannot distinguish a dated right
-- from permanent access. Only schema-2 callers use the separate union above.
create or replace function private.commit_access_observation_core(
  p_holder uuid, p_environment text, p_token uuid, p_snapshot jsonb
) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
  observation private.access_observations%rowtype;
  item jsonb;
  stored private.access_rights%rowtype;
  v_verified bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_conflict boolean := false;
  v_rights jsonb;
  v_observed jsonb;
  v_revocations jsonb;
  v_result jsonb;
begin
  select * into observation from private.access_observations
    where holder = p_holder and environment = p_environment for update;
  if not found or p_token is null or observation.token <> p_token then return '{"status":"stale"}'::jsonb; end if;
  if observation.result is not null then
    if observation.snapshot = p_snapshot then return observation.result; end if;
    raise exception 'observation retry changed';
  end if;
  if observation.deadline <= clock_timestamp() then return '{"status":"stale"}'::jsonb; end if;
  if jsonb_typeof(p_snapshot) is distinct from 'array' or jsonb_array_length(p_snapshot) > 16 then
    raise exception 'invalid access snapshot';
  end if;
  for item in select value from jsonb_array_elements(p_snapshot) loop
    if jsonb_typeof(item) is distinct from 'object'
       or (select count(*) from jsonb_object_keys(item)) not between 2 and 3
       or exists(select 1 from jsonb_object_keys(item) k where k not in ('key','product','state'))
       or (item ? 'state' and item->>'state' is distinct from 'revoked')
       or jsonb_typeof(item->'key') is distinct from 'string'
       or item->>'key' !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(item->'product') is distinct from 'string'
       or item->>'product' not in ('still_pro_v3', 'still_sync') then
      raise exception 'invalid access transaction';
    end if;
  end loop;
  if (select count(distinct value->>'key') from jsonb_array_elements(p_snapshot)) <> jsonb_array_length(p_snapshot) then
    raise exception 'duplicate access transaction';
  end if;
  -- Lock identities in deterministic order; two accounts cannot both claim the same transaction.
  for item in select value from jsonb_array_elements(p_snapshot) order by value->>'key' loop
    if not (item ? 'state') then
      insert into private.access_rights(environment, provider_key, provider_product, holder, active, verified_at)
        values(p_environment, item->>'key', item->>'product', p_holder, true, v_verified)
        on conflict(environment, provider_key) do nothing;
    end if;
    select * into stored from private.access_rights
      where environment = p_environment and provider_key = item->>'key' for update;
    if not found then continue; end if;
    if stored.provider_product <> item->>'product' or stored.provider_source <> 'revenuecat' then
      v_conflict := true;
    elsif item ? 'state' then
      if stored.active and stored.holder is not null then
        insert into private.access_revocations(holder,environment,right_id,revision)
          values(stored.holder,p_environment,stored.right_id,stored.ownership_revision+1)
          on conflict(holder,environment,right_id) do update set revision=greatest(private.access_revocations.revision,excluded.revision);
      end if;
      update private.access_rights set active=false,verified_at=v_verified,
        ownership_revision=ownership_revision+case when active then 1 else 0 end where right_id=stored.right_id;
    elsif stored.holder is distinct from p_holder then
      v_conflict := true;
      -- A different/deleted account is never silently adopted. Explicit transfer is separate.
    else
      update private.access_rights set active = true, verified_at = v_verified,
        ownership_revision = ownership_revision + case when active then 0 else 1 end
        where right_id = stored.right_id;
    end if;
  end loop;
  -- Only explicit canonical refund observations revoke RC rights. A missing/partial listing
  -- cannot erase independent rights or refresh their original offline deadline.
  select coalesce(jsonb_agg(jsonb_build_object(
    'right', right_id, 'holder', holder, 'revision', ownership_revision, 'verified_at', verified_at
  ) order by right_id), '[]'::jsonb) into v_rights
    from private.access_rights where holder = p_holder and environment = p_environment and active and term='lifetime';
  select coalesce(jsonb_agg(jsonb_build_object(
    'right',r.right_id,'holder',r.holder,'revision',r.ownership_revision,'verified_at',r.verified_at
  ) order by r.right_id),'[]'::jsonb) into v_observed from private.access_rights r
    where r.holder=p_holder and r.environment=p_environment and r.active and r.term='lifetime' and r.provider_source='revenuecat'
      and exists(select 1 from jsonb_array_elements(p_snapshot) as observed_entry(value)
        where observed_entry.value->>'key'=r.provider_key and not (observed_entry.value ? 'state'));
  select coalesce(jsonb_agg(jsonb_build_object('right', right_id, 'revision', revision) order by right_id), '[]'::jsonb)
    into v_revocations from private.access_revocations where holder = p_holder and environment = p_environment;
  v_result := jsonb_build_object('status', case when v_conflict then 'conflict' else 'committed' end,
    'rights', v_rights, 'observed_rights', v_observed, 'revocations', v_revocations, 'issuer_time', v_verified);
  update private.access_observations set snapshot = p_snapshot, result = v_result
    where holder = p_holder and environment = p_environment;
  return v_result;
end;
$$;

create or replace function private.read_linked_apple_transactions_core(p_holder uuid,p_environment text) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 if p_holder is null or p_environment is null or p_environment not in ('sandbox','production') then raise exception 'invalid Apple account scope'; end if;
 return coalesce((select jsonb_agg(item) from (select jsonb_build_object(
  'key',o.provider_key,'environment',o.environment,'bundleId',o.bundle_id,'productId',o.product_id,
  'originalTransactionId',o.original_transaction_id,'transactionId',o.original_transaction_id,'active',true) as item
  from private.apple_access_observations o join private.access_rights r on r.right_id=o.right_id
  where r.holder=p_holder and r.environment=p_environment and r.active and r.term='lifetime' and r.provider_source='apple'
  order by r.right_id limit 17) source),'[]'::jsonb);
end;
$$;

commit;
