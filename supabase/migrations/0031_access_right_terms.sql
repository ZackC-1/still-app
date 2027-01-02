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
 check((term='trial')=(kind='trial_started') and (channel='still')=(kind='trial_started')),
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

-- Only the authenticated review route marks a review subject. Keep this separate
-- from the anonymous lifecycle ledger and discard it with the account.
create table private.review_trial_subjects(holder uuid primary key references auth.users(id) on delete cascade);
alter table private.review_trial_subjects enable row level security;
revoke all on private.review_trial_subjects from public,anon,authenticated,service_role,
 still_qa_sandbox_owner,still_qa_sandbox_writer,still_entitlement_writer;
grant select on private.review_trial_subjects to still_qa_sandbox_owner;
-- With no QA policy, the QA role cannot read even a single production subject.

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
 v_counted boolean;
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
 v_counted:=p_environment='production' and not exists(select from private.review_trial_subjects where holder=p_holder);
 if p_environment='sandbox' or v_counted then
  insert into private.access_lifecycle_events(environment,event_key,occurred_at,channel,term,kind)
   values(p_environment,encode(sha256(uuid_send(v_right)),'hex'),to_timestamp(v_start/1000.0),'still','trial','trial_started');
 end if;
 return private.read_account_rights_core(p_holder,p_environment)||jsonb_build_object('counted',v_counted);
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
 insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
  select r.environment,w.subscription_id,true from private.web_subscriptions w join private.access_rights r on r.right_id=w.right_id
   where r.holder=old.id and (r.active or r.billing_retry or r.auto_renew)
  on conflict(environment,subscription_id) do update set immediate=true;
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

-- review-signin supplies the successfully minted subject and a digest of REVIEW_SIGNIN_EMAIL.
-- Never grant this RPC to a signed-in client or the general entitlement writer.
create function public.reset_review_account_trial(p_holder uuid,p_review_email_sha256 text) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform 1 from auth.users where id=p_holder and email_confirmed_at is not null and deleted_at is null
  and (banned_until is null or banned_until<=clock_timestamp()) and nullif(btrim(email),'') is not null
  and encode(sha256(convert_to(lower(btrim(email)),'UTF8')),'hex')=p_review_email_sha256 for share;
 if not found then raise exception 'review subject unavailable' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended('still-access:production:'||p_holder,0));
 insert into private.review_trial_subjects values(p_holder) on conflict do nothing;
 delete from private.access_rights where holder=p_holder and environment='production'
  and term='trial' and provider_source='still' and provider_product='still_pro_v3';
 return true;
end;
$$;
revoke all on function public.reset_review_account_trial(uuid,text)
 from public,anon,authenticated,service_role,still_qa_sandbox_owner,still_qa_sandbox_writer,still_entitlement_writer;
grant execute on function public.reset_review_account_trial(uuid,text) to service_role;

-- One checkout for life and one for recurring access. A paid, ended subscription is
-- closed to new claims but retains all receipts. Never drop the record to permit renewal.
alter table private.production_purchase_operations
 add column term text not null default 'lifetime' check(term in ('lifetime','monthly','yearly')),
 add column detached_billing bytea check(detached_billing is null or (holder is null and term<>'lifetime' and octet_length(detached_billing)=32)),
 add column subscription_ended boolean not null default false check(not subscription_ended or term<>'lifetime');
alter table private.qa_sandbox_purchase_operations
 add column term text not null default 'lifetime' check(term in ('lifetime','monthly','yearly')),
 add column detached_billing bytea check(detached_billing is null or (holder is null and term<>'lifetime' and octet_length(detached_billing)=32)),
 add column subscription_ended boolean not null default false check(not subscription_ended or term<>'lifetime');
drop index private.production_one_open_checkout;
drop index private.qa_sandbox_one_open_checkout;
create unique index production_one_open_checkout on private.production_purchase_operations(holder,(term='lifetime'))
 where status not in ('refunded','closed_unpaid') and not subscription_ended;
create unique index qa_sandbox_one_open_checkout on private.qa_sandbox_purchase_operations(holder,(term='lifetime'))
 where status not in ('refunded','closed_unpaid') and not subscription_ended;

-- Keep the billing reference on the operation's side of the account deletion boundary.
-- An observation is short-lived and consumed by exactly one canonical commit.
create table private.web_subscription_observations(
 environment text not null check(environment in ('production','sandbox')),
 subscription_id text not null check(subscription_id ~ '^sub_[a-zA-Z0-9]{1,240}$'),
 token uuid not null,
 deadline timestamptz not null,
 primary key(environment,subscription_id)
);
create table private.web_subscriptions(
 environment text not null check(environment in ('production','sandbox')),
 subscription_id text not null check(subscription_id ~ '^sub_[a-zA-Z0-9]{1,240}$'),
 operation_id uuid not null,
 customer_id text not null check(customer_id ~ '^cus_[a-zA-Z0-9]{1,240}$'),
 right_id uuid not null references private.access_rights(right_id),
 period_start bigint not null,
 refunded boolean not null,
 primary key(environment,subscription_id),
 unique(environment,operation_id),unique(right_id)
);
alter table private.web_subscription_observations enable row level security;
alter table private.web_subscriptions enable row level security;
revoke all on private.web_subscription_observations,private.web_subscriptions from public,anon,authenticated,service_role,
 still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant select,insert,update,delete on private.web_subscription_observations to still_qa_sandbox_owner;
grant select,insert,update(period_start,refunded) on private.web_subscriptions to still_qa_sandbox_owner;
grant update(expires_at,auto_renew,billing_retry) on private.access_rights to still_qa_sandbox_owner;
grant select,insert,update(immediate),delete on private.pending_subscription_cancellations to still_qa_sandbox_owner;
create policy qa_sandbox_owner on private.web_subscription_observations to still_qa_sandbox_owner
 using(environment='sandbox') with check(environment='sandbox');
create policy qa_sandbox_owner on private.web_subscriptions to still_qa_sandbox_owner
 using(environment='sandbox') with check(environment='sandbox');
create policy qa_sandbox_owner on private.pending_subscription_cancellations to still_qa_sandbox_owner
 using(environment='sandbox') with check(environment='sandbox');

-- The lock also guards trial eligibility and Apple links. A prepared session is not
-- permission to charge after a purchase on another surface.
create function private.require_subscription_eligibility(p_holder uuid,p_environment text)
returns void language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 perform pg_advisory_xact_lock(hashtextextended('still-access:'||p_environment||':'||p_holder,0));
 if exists(select from private.access_rights where environment=p_environment and holder=p_holder and active
   and (term='lifetime' or (term='subscription' and expires_at>extract(epoch from clock_timestamp())*1000))) then
  raise exception 'existing paid access' using errcode='PT409';
 end if;
end;
$$;

create function private.begin_web_subscription(p_environment text,p_subscription text)
returns uuid language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare v_token uuid:=gen_random_uuid();
begin
 insert into private.web_subscription_observations(environment,subscription_id,token,deadline)
  values(p_environment,p_subscription,v_token,clock_timestamp()+interval '45 seconds')
  on conflict(environment,subscription_id) do update set token=excluded.token,deadline=excluded.deadline;
 return v_token;
end;
$$;

create function private.commit_web_subscription(p_environment text,p_token uuid,p_operation uuid,p_session text,
 p_subscription text,p_customer text,p_term text,p_period_start bigint,p_expires_at bigint,p_auto_renew boolean,
 p_billing_retry boolean,p_active boolean,p_refunded boolean)
returns boolean language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
 h uuid;
 v_now bigint;
 v_key text;
 v_kind text;
 v_right uuid;
 v_active boolean;
 v_event text;
 prior private.web_subscriptions%rowtype;
 old_right private.access_rights%rowtype;
 first_read boolean;
 competing boolean;
 checkout_term text;
begin
 if p_term is null or p_term not in ('monthly','yearly') or p_period_start is null or p_expires_at is null
   or p_period_start<=0 or p_period_start>p_expires_at or (p_active and p_period_start=p_expires_at) or p_expires_at>9007199254740991
   or p_auto_renew is null or p_billing_retry is null or p_active is null or p_refunded is null then
  raise exception 'invalid subscription observation' using errcode='PT409';
 end if;
 if p_environment='production' then
  select holder,term into h,checkout_term from private.production_purchase_operations where operation_id=p_operation
   and stripe_session_id=p_session and term<>'lifetime' and creation_started_at is not null and status<>'closed_unpaid';
 else
  select holder,term into h,checkout_term from private.qa_sandbox_purchase_operations where operation_id=p_operation
   and stripe_session_id=p_session and term<>'lifetime' and creation_started_at is not null and status<>'closed_unpaid';
 end if;
 if not found then raise exception 'unbound subscription session' using errcode='PT409'; end if;
 if h is not null then
  if p_environment='production' then perform private.production_checkout_account(h,false);
  else perform private.qa_sandbox_subject(h,p_active and not p_refunded); end if;
  perform pg_advisory_xact_lock(hashtextextended('still-access:'||p_environment||':'||h,0));
 end if;
 delete from private.web_subscription_observations where environment=p_environment and subscription_id=p_subscription
  and token=p_token and deadline>clock_timestamp();
 if not found then return false; end if;
 select * into prior from private.web_subscriptions where environment=p_environment and subscription_id=p_subscription for update;
 first_read:=not found;
 v_now:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 if first_read and checkout_term<>p_term then raise exception 'checkout plan mismatch' using errcode='PT409'; end if;
 -- A paid Session can finish after the holder acquired access on another store.
 competing:=h is not null and exists(select from private.access_rights r where r.holder=h and r.environment=p_environment
   and r.active and r.right_id is distinct from prior.right_id and
    ((r.term='lifetime' and first_read) or (r.term='subscription' and r.expires_at>v_now)));
 v_active:=h is not null and not competing and p_active and not p_refunded and p_expires_at>v_now;
 v_key:=encode(sha256(convert_to(json_build_array('stripe',p_environment,p_subscription)::text,'UTF8')),'hex');
 if not first_read then
  if prior.operation_id<>p_operation or prior.customer_id is distinct from p_customer then
   raise exception 'subscription binding changed' using errcode='PT409';
  end if;
  select * into strict old_right from private.access_rights where right_id=prior.right_id
   and environment=p_environment and holder is not distinct from h and provider_key=v_key and term='subscription' for update;
  if p_period_start<prior.period_start or (p_period_start=prior.period_start and prior.refunded and not p_refunded) then
   return false;
  end if;
  v_right:=prior.right_id;
  update private.web_subscriptions set period_start=p_period_start,refunded=p_refunded
   where environment=p_environment and subscription_id=p_subscription
    and (period_start,refunded) is distinct from (p_period_start,p_refunded);
  update private.access_rights set expires_at=p_expires_at,verified_at=v_now,active=v_active,
   provider_product='still_pro_'||p_term,
   ownership_revision=ownership_revision+case when active<>v_active or provider_product<>'still_pro_'||p_term then 1 else 0 end,
   auto_renew=p_auto_renew,billing_retry=p_billing_retry where right_id=v_right;
  if old_right.active and not v_active and h is not null then
   insert into private.access_revocations(holder,environment,right_id,revision)
    values(h,p_environment,v_right,old_right.ownership_revision+1)
    on conflict(holder,environment,right_id) do update set revision=greatest(private.access_revocations.revision,excluded.revision);
  end if;
 else
  insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at,term,expires_at,auto_renew,billing_retry)
   values(p_environment,v_key,'still_pro_'||p_term,'revenuecat',h,v_active,v_now,'subscription',p_expires_at,p_auto_renew,p_billing_retry)
   returning right_id into v_right;
  insert into private.web_subscriptions values(p_environment,p_subscription,p_operation,p_customer,v_right,p_period_start,p_refunded);
 end if;
 v_event:=encode(sha256(convert_to(v_right::text||':'||p_period_start,'UTF8')),'hex');
 foreach v_kind in array array[
  case when first_read and v_active then 'purchase' when not first_read and p_period_start>prior.period_start and v_active then 'renewal' end,
  case when p_billing_retry then 'billing_failure' end,
  case when not p_auto_renew and (first_read or old_right.auto_renew) then 'cancellation' end,
  case when p_refunded then 'refund' when not v_active and h is not null and p_expires_at<=v_now then 'expiry' end
 ] loop
  if v_kind is not null then
   insert into private.access_lifecycle_events values(p_environment,v_event,clock_timestamp(),'web',p_term,v_kind) on conflict do nothing;
  end if;
 end loop;
 -- A refunded charge revokes access immediately. The subscription can still renew
 -- until Stripe confirms the stop, so it must continue to occupy the checkout slot.
 if not p_auto_renew and not p_billing_retry and (p_refunded or (not p_active and p_expires_at<=v_now)) then
  if p_environment='production' then update private.production_purchase_operations set subscription_ended=true where operation_id=p_operation;
  else update private.qa_sandbox_purchase_operations set subscription_ended=true where operation_id=p_operation; end if;
 end if;
 if (h is null and (p_active or p_auto_renew or p_billing_retry)) or
    (competing and (p_active or p_auto_renew or p_billing_retry)) or
    ((p_auto_renew or p_billing_retry) and (p_refunded or exists(select from private.access_rights
      where holder=h and environment=p_environment and active and term='lifetime'))) then
  insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
   values(p_environment,p_subscription,h is null or competing or p_refunded or (p_billing_retry and p_expires_at<=v_now))
   on conflict(environment,subscription_id) do update set immediate=private.pending_subscription_cancellations.immediate or excluded.immediate;
 end if;
 return true;
end;
$$;

create function private.record_paid_activation() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 -- Record exactly one conversion in the transaction granting paid access. An old
 -- receipt, a refresh, or a second device cannot manufacture an extra conversion.
 if new.active and new.term<>'trial' and new.holder is not null
   and (tg_op='INSERT' or not old.active or old.holder is distinct from new.holder)
   and (new.expires_at is null or new.expires_at>extract(epoch from clock_timestamp())*1000) then
  if new.environment='sandbox' or not exists(select from private.review_trial_subjects where holder=new.holder) then
   with converted as (
    update private.access_rights set active=false,ownership_revision=ownership_revision+1
     where holder=new.holder and environment=new.environment and term='trial' and active
      and verified_at<=new.verified_at returning right_id
   )
   insert into private.access_lifecycle_events
    select new.environment,encode(sha256(uuid_send(right_id)),'hex'),clock_timestamp(),
     case when new.provider_source='apple' then 'apple' else 'web' end,
     case when new.term='lifetime' then 'lifetime' when new.provider_product='still_pro_monthly' then 'monthly' else 'yearly' end,
     'trial_converted' from converted on conflict do nothing;
  end if;
  if new.term='lifetime' then
   insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
    select new.environment,w.subscription_id,r.billing_retry and r.expires_at<=extract(epoch from clock_timestamp())*1000
     from private.web_subscriptions w join private.access_rights r on r.right_id=w.right_id
     where r.holder=new.holder and r.environment=new.environment and (r.auto_renew or r.billing_retry)
    on conflict(environment,subscription_id) do update set immediate=private.pending_subscription_cancellations.immediate or excluded.immediate;
  end if;
 end if;
 return new;
end;
$$;
revoke all on function private.record_paid_activation() from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_owner,still_qa_sandbox_writer;
create trigger record_paid_activation after insert or update on private.access_rights
 for each row execute function private.record_paid_activation();

-- Keep the original ten-field operation contract for all earlier callers.
-- Only subscription operations expose a term. Internal recovery state stays private.
create function private.checkout_receipt(p_row jsonb) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 p_row:=p_row-'detached_billing';
 if p_row->>'term'='lifetime' then return p_row-'subscription_ended'-'term'; end if;
 return p_row-'subscription_ended';
end;
$$;
revoke all on function private.checkout_receipt(jsonb) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer;
grant execute on function private.checkout_receipt(jsonb) to still_qa_sandbox_owner;
revoke all on function private.require_subscription_eligibility(uuid,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function private.require_subscription_eligibility(uuid,text) to still_qa_sandbox_owner;
revoke all on function private.begin_web_subscription(text,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function private.begin_web_subscription(text,text) to still_qa_sandbox_owner;
revoke all on function private.commit_web_subscription(text,uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function private.commit_web_subscription(text,uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) to still_qa_sandbox_owner;

grant still_qa_sandbox_owner to postgres;
grant create on schema public to still_qa_sandbox_owner;
create function public.production_begin_web_subscription(p_subscription text) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 return private.begin_web_subscription('production',p_subscription);
end;
$$;
revoke all on function public.production_begin_web_subscription(text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_begin_web_subscription(text) to still_entitlement_writer;
create function public.production_commit_web_subscription(p_token uuid,p_operation uuid,p_session text,p_subscription text,p_customer text,p_term text,p_period_start bigint,p_expires_at bigint,p_auto_renew boolean,p_billing_retry boolean,p_active boolean,p_refunded boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 return private.commit_web_subscription('production',p_token,p_operation,p_session,p_subscription,p_customer,p_term,p_period_start,p_expires_at,p_auto_renew,p_billing_retry,p_active,p_refunded);
end;
$$;
revoke all on function public.production_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) to still_entitlement_writer;
create function public.production_read_web_subscription(p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,true);
 return (select jsonb_build_object('operation_id',w.operation_id,'stripe_session_id',o.stripe_session_id,
  'subscription_id',w.subscription_id,'customer_id',w.customer_id,'term',o.term)
  from private.web_subscriptions w join private.production_purchase_operations o on o.operation_id=w.operation_id
  where w.environment='production' and o.holder=p_holder and not o.subscription_ended);
end;
$$;
revoke all on function public.production_read_web_subscription(uuid) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_read_web_subscription(uuid) to still_entitlement_writer;
create function public.production_find_web_subscription(p_subscription text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();

 return (select jsonb_build_object('operation_id',w.operation_id,'stripe_session_id',o.stripe_session_id,
  'subscription_id',w.subscription_id,'customer_id',w.customer_id,'term',o.term)
  from private.web_subscriptions w join private.production_purchase_operations o on o.operation_id=w.operation_id
  where w.environment='production' and w.subscription_id=p_subscription);
end;
$$;
revoke all on function public.production_find_web_subscription(text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_find_web_subscription(text) to still_entitlement_writer;
create function public.production_pending_subscription_cancellations() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 return (select coalesce(jsonb_agg(item),'[]'::jsonb) from (
  select jsonb_build_object('subscription_id',subscription_id,'immediate',immediate) as item
  from private.pending_subscription_cancellations where environment='production' order by created_at,subscription_id limit 50
 ) pending);
end;
$$;
revoke all on function public.production_pending_subscription_cancellations() from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_pending_subscription_cancellations() to still_entitlement_writer;
create function public.production_confirm_subscription_cancellation(p_subscription text,p_immediate boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 delete from private.pending_subscription_cancellations where environment='production' and subscription_id=p_subscription and immediate=p_immediate;
 return found;
end;
$$;
revoke all on function public.production_confirm_subscription_cancellation(text,boolean) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_confirm_subscription_cancellation(text,boolean) to still_entitlement_writer;
-- A signed payment event can arrive after account deletion. Retain the payment
-- binding and cancellation only. The deleted holder cannot be restored by these routes.
create function public.production_detached_web_checkout(p_operation uuid,p_session text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 return (select jsonb_build_object('term',o.term,'configuration_hash',o.configuration_hash,'creation_started_at',o.creation_started_at)
  from private.production_purchase_operations o where o.operation_id=p_operation and o.holder is null and o.term in ('monthly','yearly')
   and o.creation_started_at is not null and o.status not in ('closed_unpaid','refunded')
   and p_session ~ '^cs_live_[A-Za-z0-9]{1,200}$'
   and (o.stripe_session_id=p_session or (o.stripe_session_id is null and o.status in ('prepared','recovery_required'))));
end;
$$;
revoke all on function public.production_detached_web_checkout(uuid,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_detached_web_checkout(uuid,text) to still_entitlement_writer;

create function public.production_cancel_detached_web_checkout(p_operation uuid,p_session text,p_subscription text,p_customer text,p_term text,p_configuration_hash text) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
 fingerprint bytea;
begin
 perform private.production_checkout_session();
 if p_subscription is null or p_subscription !~ '^sub_[A-Za-z0-9]{1,200}$'
    or p_customer is null or p_customer !~ '^cus_[A-Za-z0-9]{1,200}$' then return false; end if;
 fingerprint:=sha256(convert_to(p_subscription||':'||p_customer,'UTF8'));
 if exists(select from private.web_subscriptions w where w.environment='production'
   and (w.operation_id=p_operation or w.subscription_id=p_subscription)
   and (w.operation_id,w.subscription_id,w.customer_id) is distinct from (p_operation,p_subscription,p_customer)) then
  return false;
 end if;
 update private.production_purchase_operations o set stripe_session_id=p_session,detached_billing=fingerprint,
  paid_at=coalesce(o.paid_at,clock_timestamp()),updated_at=clock_timestamp(),
  status=case when o.status in ('prepared','recovery_required','session_bound') then 'paid_verified' else o.status end
  where o.operation_id=p_operation and o.holder is null and o.term in ('monthly','yearly')
   and o.creation_started_at is not null and o.status not in ('closed_unpaid','refunded')
   and p_session ~ '^cs_live_[A-Za-z0-9]{1,200}$'
   and (o.stripe_session_id=p_session or (o.stripe_session_id is null and o.status in ('prepared','recovery_required')))
   and o.term=p_term and o.configuration_hash=p_configuration_hash
   and (o.detached_billing is null or o.detached_billing=fingerprint);
 if not found then return false; end if;
 insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
  values('production',p_subscription,true)
  on conflict(environment,subscription_id) do update set immediate=true;
 return true;
end;
$$;
revoke all on function public.production_cancel_detached_web_checkout(uuid,text,text,text,text,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_cancel_detached_web_checkout(uuid,text,text,text,text,text) to still_entitlement_writer;

create function public.qa_sandbox_detached_web_checkout(p_operation uuid,p_session text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_session();
 return (select jsonb_build_object('term',o.term,'configuration_hash',o.configuration_hash,'creation_started_at',o.creation_started_at)
  from private.qa_sandbox_purchase_operations o where o.operation_id=p_operation and o.holder is null and o.term in ('monthly','yearly')
   and o.creation_started_at is not null and o.status not in ('closed_unpaid','refunded')
   and p_session ~ '^cs_test_[A-Za-z0-9]{1,200}$'
   and (o.stripe_session_id=p_session or (o.stripe_session_id is null and o.status in ('prepared','recovery_required'))));
end;
$$;
alter function public.qa_sandbox_detached_web_checkout(uuid,text) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_detached_web_checkout(uuid,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_detached_web_checkout(uuid,text) to still_qa_sandbox_writer,still_qa_sandbox_owner;

create function public.qa_sandbox_cancel_detached_web_checkout(p_operation uuid,p_session text,p_subscription text,p_customer text,p_term text,p_configuration_hash text) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
 fingerprint bytea;
begin
 perform private.qa_sandbox_session();
 if p_subscription is null or p_subscription !~ '^sub_[A-Za-z0-9]{1,200}$'
    or p_customer is null or p_customer !~ '^cus_[A-Za-z0-9]{1,200}$' then return false; end if;
 fingerprint:=sha256(convert_to(p_subscription||':'||p_customer,'UTF8'));
 if exists(select from private.web_subscriptions w where w.environment='sandbox'
   and (w.operation_id=p_operation or w.subscription_id=p_subscription)
   and (w.operation_id,w.subscription_id,w.customer_id) is distinct from (p_operation,p_subscription,p_customer)) then
  return false;
 end if;
 update private.qa_sandbox_purchase_operations o set stripe_session_id=p_session,detached_billing=fingerprint,
  paid_at=coalesce(o.paid_at,clock_timestamp()),updated_at=clock_timestamp(),
  status=case when o.status in ('prepared','recovery_required','session_bound') then 'paid_verified' else o.status end
  where o.operation_id=p_operation and o.holder is null and o.term in ('monthly','yearly')
   and o.creation_started_at is not null and o.status not in ('closed_unpaid','refunded')
   and p_session ~ '^cs_test_[A-Za-z0-9]{1,200}$'
   and (o.stripe_session_id=p_session or (o.stripe_session_id is null and o.status in ('prepared','recovery_required')))
   and o.term=p_term and o.configuration_hash=p_configuration_hash
   and (o.detached_billing is null or o.detached_billing=fingerprint);
 if not found then return false; end if;
 insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
  values('sandbox',p_subscription,true)
  on conflict(environment,subscription_id) do update set immediate=true;
 return true;
end;
$$;
alter function public.qa_sandbox_cancel_detached_web_checkout(uuid,text,text,text,text,text) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_cancel_detached_web_checkout(uuid,text,text,text,text,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_cancel_detached_web_checkout(uuid,text,text,text,text,text) to still_qa_sandbox_writer,still_qa_sandbox_owner;

create function public.qa_sandbox_begin_web_subscription(p_subscription text) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 return private.begin_web_subscription('sandbox',p_subscription);
end;
$$;
alter function public.qa_sandbox_begin_web_subscription(text) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_begin_web_subscription(text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_begin_web_subscription(text) to still_qa_sandbox_writer,still_qa_sandbox_owner;
create function public.qa_sandbox_commit_web_subscription(p_token uuid,p_operation uuid,p_session text,p_subscription text,p_customer text,p_term text,p_period_start bigint,p_expires_at bigint,p_auto_renew boolean,p_billing_retry boolean,p_active boolean,p_refunded boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 return private.commit_web_subscription('sandbox',p_token,p_operation,p_session,p_subscription,p_customer,p_term,p_period_start,p_expires_at,p_auto_renew,p_billing_retry,p_active,p_refunded);
end;
$$;
alter function public.qa_sandbox_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean) to still_qa_sandbox_writer,still_qa_sandbox_owner;
create function public.qa_sandbox_read_web_subscription(p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_subject(p_holder,true);
 return (select jsonb_build_object('operation_id',w.operation_id,'stripe_session_id',o.stripe_session_id,
  'subscription_id',w.subscription_id,'customer_id',w.customer_id,'term',o.term)
  from private.web_subscriptions w join private.qa_sandbox_purchase_operations o on o.operation_id=w.operation_id
  where w.environment='sandbox' and o.holder=p_holder and not o.subscription_ended);
end;
$$;
alter function public.qa_sandbox_read_web_subscription(uuid) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_read_web_subscription(uuid) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_read_web_subscription(uuid) to still_qa_sandbox_writer,still_qa_sandbox_owner;
create function public.qa_sandbox_find_web_subscription(p_subscription text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin

 return (select jsonb_build_object('operation_id',w.operation_id,'stripe_session_id',o.stripe_session_id,
  'subscription_id',w.subscription_id,'customer_id',w.customer_id,'term',o.term)
  from private.web_subscriptions w join private.qa_sandbox_purchase_operations o on o.operation_id=w.operation_id
  where w.environment='sandbox' and w.subscription_id=p_subscription);
end;
$$;
alter function public.qa_sandbox_find_web_subscription(text) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_find_web_subscription(text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_find_web_subscription(text) to still_qa_sandbox_writer,still_qa_sandbox_owner;
create function public.qa_sandbox_pending_subscription_cancellations() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 return (select coalesce(jsonb_agg(item),'[]'::jsonb) from (
  select jsonb_build_object('subscription_id',subscription_id,'immediate',immediate) as item
  from private.pending_subscription_cancellations where environment='sandbox' order by created_at,subscription_id limit 50
 ) pending);
end;
$$;
alter function public.qa_sandbox_pending_subscription_cancellations() owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_pending_subscription_cancellations() from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_pending_subscription_cancellations() to still_qa_sandbox_writer,still_qa_sandbox_owner;
create function public.qa_sandbox_confirm_subscription_cancellation(p_subscription text,p_immediate boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 delete from private.pending_subscription_cancellations where environment='sandbox' and subscription_id=p_subscription and immediate=p_immediate;
 return found;
end;
$$;
alter function public.qa_sandbox_confirm_subscription_cancellation(text,boolean) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_confirm_subscription_cancellation(text,boolean) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_confirm_subscription_cancellation(text,boolean) to still_qa_sandbox_writer,still_qa_sandbox_owner;
revoke create on schema public from still_qa_sandbox_owner;
revoke still_qa_sandbox_owner from postgres;

-- Put the exact plan on the operation, before any provider call. Lifetime and
-- recurring purchases recover independently. Only one recurring plan can be open.
grant still_qa_sandbox_owner to postgres;
grant create on schema public to still_qa_sandbox_owner;
create or replace function public.production_prepare_checkout_operation(p_operation uuid,p_holder uuid,p_configuration_hash text,p_surface text,p_build text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 perform private.production_checkout_session();
 perform private.production_checkout_admission(p_surface,p_build);
 perform private.production_checkout_account(p_holder,true);
 if p_operation is null or p_configuration_hash is null or p_configuration_hash !~ '^[0-9a-f]{64}$' then raise exception 'invalid production checkout scope'; end if;
 select * into stored from private.production_purchase_operations where operation_id=p_operation for update;
 if found then
  if stored.term<>'lifetime' or stored.holder is distinct from p_holder or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'checkout retry changed'; end if;
  return private.checkout_receipt(to_jsonb(stored));
 end if;
 select * into stored from private.production_purchase_operations where holder=p_holder and term='lifetime' and status not in ('refunded','closed_unpaid') for update;
 if found then
  if stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unresolved checkout configuration changed'; end if;
  return private.checkout_receipt(to_jsonb(stored)); -- Lost acknowledgement recovers the same immutable attempt.
 end if;
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash)
  values(p_operation,p_holder,p_configuration_hash) returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.production_prepare_checkout_operation_accepting(p_operation uuid,p_holder uuid,p_configuration_hash text,p_accepted_hashes text[],p_surface text,p_build text) returns jsonb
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
  if stored.term<>'lifetime' or stored.holder is distinct from p_holder or not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'checkout retry changed'; end if;
  return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
 end if;
 select * into stored from private.production_purchase_operations where holder=p_holder and term='lifetime' and status not in ('refunded','closed_unpaid') for update;
 if found then
  if not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'unresolved checkout configuration changed'; end if;
  -- Lost acknowledgement recovers the same immutable attempt.
  return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
 end if;
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash)
  values(p_operation,p_holder,p_configuration_hash) returning * into stored;
 return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',null);
end;
$$;
create or replace function public.production_prepare_term_checkout(p_operation uuid,p_holder uuid,p_configuration_hash text,p_accepted_hashes text[],p_surface text,p_build text,p_term text) returns jsonb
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
 if p_term is null or p_term not in ('monthly','yearly') then raise exception 'invalid subscription term' using errcode='PT409'; end if;
 select * into stored from private.production_purchase_operations where operation_id=p_operation for update;
 if found then
  if stored.term<>p_term or stored.subscription_ended then raise exception 'unresolved subscription checkout' using errcode='PT409'; end if;
  if stored.holder is distinct from p_holder or not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'checkout retry changed'; end if;
  return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
 end if;
 select * into stored from private.production_purchase_operations where holder=p_holder and term<>'lifetime' and not subscription_ended and status not in ('refunded','closed_unpaid') for update;
 if found then
  if stored.term<>p_term or stored.subscription_ended then raise exception 'unresolved subscription checkout' using errcode='PT409'; end if;
  if not (stored.configuration_hash=any(p_accepted_hashes)) then raise exception 'unresolved checkout configuration changed'; end if;
  -- Lost acknowledgement recovers the same immutable attempt.
  return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
 end if;
 perform private.require_subscription_eligibility(p_holder,'production');
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,term)
  values(p_operation,p_holder,p_configuration_hash,p_term) returning * into stored;
 return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',null);
end;
$$;
revoke all on function public.production_prepare_term_checkout(uuid,uuid,text,text[],text,text,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.production_prepare_term_checkout(uuid,uuid,text,text[],text,text,text) to still_entitlement_writer;
create or replace function public.qa_sandbox_prepare_checkout_operation(p_operation uuid,p_holder uuid,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.qa_sandbox_purchase_operations%rowtype;
begin
 perform private.qa_sandbox_subject(p_holder,true);
 if p_operation is null or p_configuration_hash is null or p_configuration_hash !~ '^[0-9a-f]{64}$' then raise exception 'invalid QA checkout scope'; end if;
 select * into stored from private.qa_sandbox_purchase_operations where operation_id=p_operation for update;
 if found then
  if stored.term<>'lifetime' or stored.holder is distinct from p_holder or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'checkout retry changed'; end if;
  return private.checkout_receipt(to_jsonb(stored));
 end if;
 select * into stored from private.qa_sandbox_purchase_operations where holder=p_holder and term='lifetime' and status not in ('refunded','closed_unpaid') for update;
 if found then
  if stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unresolved checkout configuration changed'; end if;
  return private.checkout_receipt(to_jsonb(stored)); -- Lost acknowledgement recovers the same immutable attempt.
 end if;
 insert into private.qa_sandbox_purchase_operations(operation_id,holder,configuration_hash)
  values(p_operation,p_holder,p_configuration_hash) returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.qa_sandbox_prepare_term_checkout(p_operation uuid,p_holder uuid,p_configuration_hash text,p_term text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.qa_sandbox_purchase_operations%rowtype;
begin
 perform private.qa_sandbox_subject(p_holder,true);
 if p_operation is null or p_configuration_hash is null or p_configuration_hash !~ '^[0-9a-f]{64}$' then raise exception 'invalid QA checkout scope'; end if;
 if p_term is null or p_term not in ('monthly','yearly') then raise exception 'invalid subscription term' using errcode='PT409'; end if;
 select * into stored from private.qa_sandbox_purchase_operations where operation_id=p_operation for update;
 if found then
  if stored.term<>p_term or stored.subscription_ended then raise exception 'unresolved subscription checkout' using errcode='PT409'; end if;
  if stored.holder is distinct from p_holder or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'checkout retry changed'; end if;
  return private.checkout_receipt(to_jsonb(stored));
 end if;
 select * into stored from private.qa_sandbox_purchase_operations where holder=p_holder and term<>'lifetime' and not subscription_ended and status not in ('refunded','closed_unpaid') for update;
 if found then
  if stored.term<>p_term or stored.subscription_ended then raise exception 'unresolved subscription checkout' using errcode='PT409'; end if;
  if stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unresolved checkout configuration changed'; end if;
  return private.checkout_receipt(to_jsonb(stored)); -- Lost acknowledgement recovers the same immutable attempt.
 end if;
 perform private.require_subscription_eligibility(p_holder,'sandbox');
 insert into private.qa_sandbox_purchase_operations(operation_id,holder,configuration_hash,term)
  values(p_operation,p_holder,p_configuration_hash,p_term) returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
alter function public.qa_sandbox_prepare_term_checkout(uuid,uuid,text,text) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_prepare_term_checkout(uuid,uuid,text,text) from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.qa_sandbox_prepare_term_checkout(uuid,uuid,text,text) to still_qa_sandbox_writer,still_qa_sandbox_owner;
create or replace function public.production_claim_checkout_creation(p_operation uuid,p_holder uuid,p_configuration_hash text,p_surface text,p_build text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype; claimed boolean:=false;
begin
 perform private.production_checkout_session();
 perform private.production_checkout_admission(p_surface,p_build);
 perform private.production_checkout_account(p_holder,true);
 select * into stored from private.production_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unknown production checkout configuration'; end if;
 if stored.term<>'lifetime' and stored.paid_at is null then
  perform private.require_subscription_eligibility(p_holder,'production');
 end if;
 if stored.creation_started_at is null and stored.stripe_session_id is null and stored.status='prepared' then
  update private.production_purchase_operations set creation_started_at=clock_timestamp(),updated_at=clock_timestamp()
   where operation_id=p_operation returning * into stored;
  claimed:=true;
 end if;
 -- A claimed/ambiguous request is never automatically released, including after provider
 -- idempotency expiry. Recovery is a read/bind of this exact attempt, never another create.
 return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'claimed',claimed);
end;
$$;
create or replace function public.qa_sandbox_claim_checkout_creation(p_operation uuid,p_holder uuid,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.qa_sandbox_purchase_operations%rowtype; claimed boolean:=false;
begin
 perform private.qa_sandbox_subject(p_holder,true);
 select * into stored from private.qa_sandbox_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unknown QA checkout configuration'; end if;
 if stored.term<>'lifetime' and stored.paid_at is null then
  perform private.require_subscription_eligibility(p_holder,'sandbox');
 end if;
 if stored.creation_started_at is null and stored.stripe_session_id is null and stored.status='prepared' then
  update private.qa_sandbox_purchase_operations set creation_started_at=clock_timestamp(),updated_at=clock_timestamp()
   where operation_id=p_operation returning * into stored;
  claimed:=true;
 end if;
 -- A claimed/ambiguous request is never automatically released, including after provider
 -- idempotency expiry. Recovery is a read/bind of this exact attempt, never another create.
 return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'claimed',claimed);
end;
$$;
create or replace function public.production_bind_checkout_session(p_operation uuid,p_holder uuid,p_session text,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 -- An already-created Session may be recovered/bound after disablement; this issues no grant.
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 if p_session is null or p_session !~ '^cs_live_[A-Za-z0-9_]{1,240}$' then raise exception 'invalid production checkout Session'; end if;
 select * into stored from private.production_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash or stored.creation_started_at is null then raise exception 'unknown production checkout configuration'; end if;
 if stored.stripe_session_id is not null and stored.stripe_session_id<>p_session then raise exception 'checkout Session changed'; end if;
 if stored.status in ('refunded','closed_unpaid') and stored.stripe_session_id is null then raise exception 'closed production checkout operation'; end if;
 update private.production_purchase_operations set stripe_session_id=p_session,
  status=case when status='prepared' then 'session_bound' else status end,updated_at=clock_timestamp() where operation_id=p_operation returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.production_read_checkout_operation(p_operation uuid,p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 return (select private.checkout_receipt(to_jsonb(o)) from private.production_purchase_operations o where operation_id=p_operation and holder=p_holder);
end;
$$;
create or replace function public.production_record_checkout_status(p_operation uuid,p_session text,p_status text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 perform private.production_checkout_session();
 select * into stored from private.production_purchase_operations where operation_id=p_operation and stripe_session_id is not distinct from p_session for update;
 if not found then raise exception 'unknown production checkout Session'; end if;
 if p_session is null and (p_status<>'recovery_required' or stored.creation_started_at is null) then raise exception 'unbound production checkout Session'; end if;
 if stored.status=p_status then return private.checkout_receipt(to_jsonb(stored)); end if;
 if stored.status in ('refunded','closed_unpaid') then raise exception 'terminal production checkout operation'; end if;
 if p_status='refunded' then null; -- Exact known Session canonical negative; stopped sales and deleted accounts allowed.
 elsif p_status='closed_unpaid' and stored.status in ('session_bound','recovery_required') and stored.paid_at is null then
  -- The caller must independently verify this Session is expired/cancelled and unpaid.
  null;
 elsif p_status='recovery_required' then null; -- Retains the same operation and Session.
 elsif (stored.status,p_status) in (('session_bound','paid_verified'),('recovery_required','paid_verified'),
  ('paid_verified','import_pending'),('recovery_required','import_pending'),('import_pending','imported'),
  ('recovery_required','imported'),('imported','access_observed')) then null;
 else raise exception 'invalid production checkout transition'; end if;
 update private.production_purchase_operations set status=p_status,
  paid_at=case when p_status in ('paid_verified','import_pending','imported','access_observed','refunded') then coalesce(paid_at,clock_timestamp()) else paid_at end,
  updated_at=clock_timestamp() where operation_id=p_operation returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.qa_sandbox_bind_checkout_session(p_operation uuid,p_holder uuid,p_session text,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.qa_sandbox_purchase_operations%rowtype;
begin
 -- An already-created Session may be recovered/bound after disablement; this issues no grant.
 perform private.qa_sandbox_subject(p_holder,false);
 if p_session is null or p_session !~ '^cs_test_[A-Za-z0-9_]{1,240}$' then raise exception 'invalid QA checkout Session'; end if;
 select * into stored from private.qa_sandbox_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash or stored.creation_started_at is null then raise exception 'unknown QA checkout configuration'; end if;
 if stored.stripe_session_id is not null and stored.stripe_session_id<>p_session then raise exception 'checkout Session changed'; end if;
 if stored.status in ('refunded','closed_unpaid') and stored.stripe_session_id is null then raise exception 'closed QA checkout operation'; end if;
 update private.qa_sandbox_purchase_operations set stripe_session_id=p_session,
  status=case when status='prepared' then 'session_bound' else status end,updated_at=clock_timestamp() where operation_id=p_operation returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.qa_sandbox_read_checkout_operation(p_operation uuid,p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_subject(p_holder,false);
 return (select private.checkout_receipt(to_jsonb(o)) from private.qa_sandbox_purchase_operations o where operation_id=p_operation and holder=p_holder);
end;
$$;
create or replace function public.qa_sandbox_record_checkout_status(p_operation uuid,p_session text,p_status text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.qa_sandbox_purchase_operations%rowtype;
begin
 perform private.qa_sandbox_session();
 select * into stored from private.qa_sandbox_purchase_operations where operation_id=p_operation and stripe_session_id is not distinct from p_session for update;
 if not found then raise exception 'unknown QA checkout Session'; end if;
 if p_session is null and (p_status<>'recovery_required' or stored.creation_started_at is null) then raise exception 'unbound QA checkout Session'; end if;
 if stored.status=p_status then return private.checkout_receipt(to_jsonb(stored)); end if;
 if stored.status in ('refunded','closed_unpaid') then raise exception 'terminal QA checkout operation'; end if;
 if p_status='refunded' then null; -- Exact known Session canonical negative; disabled membership allowed.
 elsif p_status='closed_unpaid' and stored.status in ('session_bound','recovery_required') and stored.paid_at is null then
  -- The caller must independently verify this Session is expired/cancelled and unpaid.
  null;
 elsif p_status='recovery_required' then null; -- Retains the same operation and Session.
 elsif (stored.status,p_status) in (('session_bound','paid_verified'),('recovery_required','paid_verified'),
  ('paid_verified','import_pending'),('recovery_required','import_pending'),('import_pending','imported'),
  ('recovery_required','imported'),('imported','access_observed')) then null;
 else raise exception 'invalid QA checkout transition'; end if;
 update private.qa_sandbox_purchase_operations set status=p_status,
  paid_at=case when p_status in ('paid_verified','import_pending','imported','access_observed','refunded') then coalesce(paid_at,clock_timestamp()) else paid_at end,
  updated_at=clock_timestamp() where operation_id=p_operation returning * into stored;
 return private.checkout_receipt(to_jsonb(stored));
end;
$$;
create or replace function public.production_read_priced_checkout_operation(p_operation uuid,p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 return (select jsonb_build_object('operation',private.checkout_receipt(to_jsonb(o)),'price',private.production_checkout_price(o.operation_id))
  from private.production_purchase_operations o where o.operation_id=p_operation and o.holder=p_holder);
end;
$$;
create or replace function public.production_close_unstarted_checkout(p_operation uuid,p_holder uuid,p_configuration_hash text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.production_purchase_operations%rowtype;
begin
 perform private.production_checkout_session();
 perform private.production_checkout_account(p_holder,false);
 select * into stored from private.production_purchase_operations where operation_id=p_operation and holder=p_holder for update;
 if not found or stored.configuration_hash is distinct from p_configuration_hash then raise exception 'unknown production checkout configuration'; end if;
 if stored.status='closed_unpaid' and stored.stripe_session_id is null then
  return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
 end if;
 if stored.stripe_session_id is not null or stored.paid_at is not null or stored.creation_started_at is null
  or stored.creation_started_at>clock_timestamp()-interval '10 minutes' or stored.status not in ('prepared','recovery_required') then
  raise exception 'production checkout operation is not unstarted';
 end if;
 update private.production_purchase_operations set status='closed_unpaid',updated_at=clock_timestamp()
  where operation_id=p_operation returning * into stored;
 return jsonb_build_object('operation',private.checkout_receipt(to_jsonb(stored)),'price',private.production_checkout_price(stored.operation_id));
end;
$$;
revoke create on schema public from still_qa_sandbox_owner;
revoke still_qa_sandbox_owner from postgres;
-- The service-role export adapter supplies only the subject of the verified account JWT.
-- Include historical and inactive rights without returning provider keys or proof material.
create function public.export_account_rights(p_holder uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
 v_now bigint:=floor(extract(epoch from statement_timestamp())*1000)::bigint;
 v_rights jsonb;
begin
 perform 1 from auth.users where id=p_holder and email_confirmed_at is not null and deleted_at is null
  and (banned_until is null or banned_until<=clock_timestamp()) for share;
 if not found then raise exception 'export subject unavailable' using errcode='42501'; end if;
 select coalesce(jsonb_agg(jsonb_build_object(
   'environment',environment,'provider_source',provider_source,'provider_product',provider_product,
   'term',term,'expires_at',expires_at,'auto_renew',auto_renew,'billing_retry',billing_retry,
   'active',active and (expires_at is null or expires_at>v_now))
   order by verified_at,right_id),'[]'::jsonb) into v_rights from private.access_rights where holder=p_holder;
 return jsonb_build_object('holder',p_holder,'rights',v_rights);
end;
$$;
revoke all on function public.export_account_rights(uuid)
 from public,anon,authenticated,service_role,still_qa_sandbox_owner,still_qa_sandbox_writer,still_entitlement_writer;
grant execute on function public.export_account_rights(uuid) to service_role;

-- Apple trial receipts are spent independently of the account record. The digest already
-- includes the verified transaction environment. A deleted account cannot free a receipt.
create table private.apple_trial_redemptions (
 environment text not null check(environment in ('production','sandbox')),
 provider_key text not null check(provider_key ~ '^[0-9a-f]{64}$'),
 primary key(environment,provider_key)
);
alter table private.apple_trial_redemptions enable row level security;
revoke all on private.apple_trial_redemptions from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant insert on private.apple_trial_redemptions to still_qa_sandbox_owner;
create policy qa_sandbox_owner on private.apple_trial_redemptions for insert to still_qa_sandbox_owner with check(environment='sandbox');

create function public.start_apple_backup_trial(p_holder uuid,p_key text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 insert into private.apple_trial_redemptions values('production',p_key) on conflict do nothing;
 if not found then raise exception 'account trial unavailable' using errcode='PT409'; end if;
 return public.start_account_trial(p_holder,'production');
end;
$$;
create function public.qa_sandbox_start_apple_backup_trial(p_holder uuid,p_key text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.qa_sandbox_subject(p_holder,true);
 insert into private.apple_trial_redemptions values('sandbox',p_key) on conflict do nothing;
 if not found then raise exception 'account trial unavailable' using errcode='PT409'; end if;
 return private.start_account_trial_core(p_holder,'sandbox');
end;
$$;

-- The original transaction owns one right for the group. A refunded renewal is terminal
-- only for its own transaction. A stale receipt cannot replace a newer period.
alter table private.apple_access_observations
 add column period_transaction text,
 add column period_start bigint,
 add column period_signed bigint,
 add column period_refunded boolean not null default false;
grant update(product_id,period_transaction,period_start,period_signed,period_refunded)
 on private.apple_access_observations to still_qa_sandbox_owner;
grant update(provider_product,expires_at,auto_renew,billing_retry) on private.access_rights to still_qa_sandbox_owner;

alter table private.apple_sandbox_review_access
 drop constraint apple_sandbox_review_access_product_id_check,
 add constraint apple_sandbox_review_access_product_id_check check(product_id in ('still_pro_v3','still_pro_monthly','still_pro_yearly')),
 add column period_transaction text,
 add column period_start bigint,
 add column period_signed bigint,
 add column expires_at bigint;

create function private.valid_apple_period(p_data jsonb,p_active boolean,p_now bigint) returns boolean
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 return coalesce(p_active is not null and jsonb_typeof(p_data)='object' and
  p_data->>'product' in ('still_pro_monthly','still_pro_yearly') and
  jsonb_typeof(p_data->'transaction')='string' and p_data->>'transaction' ~ '^[1-9][0-9]{0,39}$' and
  jsonb_typeof(p_data->'autoRenew')='boolean' and jsonb_typeof(p_data->'billingRetry')='boolean' and
  jsonb_typeof(p_data->'refunded')='boolean' and jsonb_typeof(p_data->'renewal')='boolean' and
  (p_data->>'signedAt')::bigint between p_now-300000 and p_now+60000 and
  (p_data->>'purchasedAt')::bigint between 1 and (p_data->>'signedAt')::bigint and
  (p_data->>'expiresAt')::bigint between (p_data->>'purchasedAt')::bigint+1 and 9007199254740991 and
  (not p_active or (not (p_data->>'refunded')::boolean and (p_data->>'expiresAt')::bigint>p_now)),false);
end;
$$;

-- Production and sandbox preserve the original account, link, transfer and stale-token fences.
create or replace function private.begin_apple_access_observation_core(
 p_key text,p_environment text,p_bundle text,p_product text,p_original text
) returns uuid
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare v_token uuid := gen_random_uuid(); v_right uuid; stored private.apple_access_observations%rowtype;
begin
 if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_environment is null or p_environment not in ('sandbox','production')
   or p_bundle is null or length(p_bundle)>160 or p_bundle !~ '^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$'
   or p_product is null or p_product not in ('still_pro_v3','still_pro_monthly','still_pro_yearly') or p_original is null or p_original !~ '^[1-9][0-9]{0,39}$' then
  raise exception 'invalid Apple identity';
 end if;
 -- Stable random right, independent of auth users; deleting an account cannot destroy local access.
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,active,verified_at,term,expires_at,auto_renew,billing_retry)
  values(p_environment,p_key,p_product,'apple',false,0,
   case when p_product='still_pro_v3' then 'lifetime' else 'subscription' end,
   case when p_product<>'still_pro_v3' then 1 end,case when p_product<>'still_pro_v3' then false end,
   case when p_product<>'still_pro_v3' then false end) on conflict(environment,provider_key) do nothing;
 select right_id into v_right from private.access_rights where environment=p_environment and provider_key=p_key and provider_source='apple';
 if v_right is null then raise exception 'Apple identity source conflict'; end if;
 insert into private.apple_access_observations(environment,provider_key,right_id,bundle_id,product_id,original_transaction_id,token,deadline)
  values(p_environment,p_key,v_right,p_bundle,p_product,p_original,v_token,clock_timestamp()+interval '90 seconds')
  on conflict(environment,provider_key) do nothing;
 select * into stored from private.apple_access_observations where environment=p_environment and provider_key=p_key for update;
 if stored.bundle_id<>p_bundle or (stored.product_id='still_pro_v3')<>(p_product='still_pro_v3') or stored.original_transaction_id<>p_original then
  raise exception 'Apple identity changed';
 end if;
 update private.apple_access_observations set token=v_token,deadline=clock_timestamp()+interval '90 seconds'
  where environment=p_environment and provider_key=p_key;
 return v_token;
end;
$$;

create or replace function public.begin_apple_sandbox_review_observation(p_key text,p_bundle text,p_product text,p_original text)
returns uuid language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare v_token uuid:=gen_random_uuid(); stored private.apple_sandbox_review_access%rowtype;
begin
 if session_user<>'still_entitlement_writer' and not pg_catalog.pg_has_role(session_user,current_user,'USAGE') then
  raise exception 'production server role required' using errcode='42501';
 end if;
 if p_key is null or p_key !~ '^[0-9a-f]{64}$'
  or p_bundle is null or length(p_bundle)>160 or p_bundle !~ '^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$'
  or p_product is null or p_product not in ('still_pro_v3','still_pro_monthly','still_pro_yearly') or p_original is null or p_original !~ '^[1-9][0-9]{0,39}$' then
  raise exception 'invalid Apple review identity';
 end if;
 insert into private.apple_sandbox_review_access(provider_key,bundle_id,product_id,original_transaction_id,token,deadline)
  values(p_key,p_bundle,p_product,p_original,v_token,clock_timestamp()+interval '90 seconds')
  on conflict(provider_key) do nothing;
 select * into stored from private.apple_sandbox_review_access where provider_key=p_key for update;
 if stored.bundle_id<>p_bundle or (stored.product_id='still_pro_v3')<>(p_product='still_pro_v3') or stored.original_transaction_id<>p_original then
  raise exception 'Apple review identity changed';
 end if;
 update private.apple_sandbox_review_access set token=v_token,deadline=clock_timestamp()+interval '90 seconds'
  where provider_key=p_key;
 return v_token;
end;
$$;

create or replace function private.apply_apple_observation_core(
 p_key text,p_environment text,p_token uuid,p_active boolean,p_target uuid,p_operation uuid,p_revision bigint,p_source uuid,p_data jsonb
) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare observation private.apple_access_observations%rowtype; stored private.access_rights%rowtype;
 operation private.apple_access_link_operations%rowtype; v_status text:='verified';
 v_kind text; v_event bigint; v_term text;
 v_now bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint; v_previous uuid;
begin
 select * into observation from private.apple_access_observations where environment=p_environment and provider_key=p_key for update;
 if not found or p_token is null or observation.token<>p_token or observation.deadline<=clock_timestamp() then return '{"status":"stale"}'; end if;
 if p_active is null or (p_target is null and (p_operation is not null or p_revision is not null or p_source is not null))
   or (p_target is not null and (p_operation is null or p_revision is null or p_revision<0 or p_revision>9007199254740990))
   or (p_source is not null and p_source=p_target) then raise exception 'invalid Apple link scope'; end if;
 select * into stored from private.access_rights where right_id=observation.right_id for update;
 if not found or stored.provider_source<>'apple' or (stored.term='subscription')<>(p_data is not null) then
  raise exception 'Apple period required only for subscriptions';
 end if;
 if p_data is not null then
  if not private.valid_apple_period(p_data,p_active,v_now) then raise exception 'invalid Apple period'; end if;
  if observation.period_signed>(p_data->>'signedAt')::bigint or observation.period_start>(p_data->>'purchasedAt')::bigint
   or (observation.period_refunded and not (p_data->>'refunded')::boolean and (observation.period_transaction=p_data->>'transaction'
     or observation.period_start>=(p_data->>'purchasedAt')::bigint)) then return '{"status":"stale"}'; end if;
 end if;
 -- Refund is authoritative even when an attempted link has stale/conflicting account authority.
 if p_data is null and (not p_active or (not stored.active and stored.verified_at>0)) then
  if stored.active then
   update private.access_rights set active=false,ownership_revision=ownership_revision+1,verified_at=v_now where right_id=stored.right_id;
   if stored.holder is not null then
    insert into private.access_revocations(holder,environment,right_id,revision) values(stored.holder,p_environment,stored.right_id,stored.ownership_revision+1)
     on conflict(holder,environment,right_id) do update set revision=greatest(private.access_revocations.revision,excluded.revision);
   end if;
  elsif stored.verified_at=0 then
   -- The first canonical observation can already be refunded. Persist that negative fact so
   -- a later stale active receipt cannot activate the otherwise unvalidated placeholder row.
   update private.access_rights set verified_at=v_now where right_id=stored.right_id;
  end if;
  if stored.active or stored.verified_at=0 then
   insert into private.access_lifecycle_events values(p_environment,encode(sha256(uuid_send(gen_random_uuid())),'hex'),clock_timestamp(),'apple','lifetime','refund')
    on conflict do nothing;
  end if;
  return '{"status":"revoked"}';
 end if;
 if p_active and p_data is not null and coalesce(p_target,stored.holder) is not null then
  perform pg_advisory_xact_lock(hashtextextended('still-access:'||p_environment||':'||coalesce(p_target,stored.holder),0));
  if exists(select from private.access_rights r where r.environment=p_environment
     and r.holder=coalesce(p_target,stored.holder) and r.right_id<>stored.right_id
     and r.active and r.term='subscription' and r.expires_at>v_now) then
   return '{"status":"stale"}';
  end if;
 end if;
 if p_active and p_target is not null then
  -- Current database account confirmation guards deletion/confirmation races after JWT verification.
  if not private.qa_sandbox_confirmed_account(p_target,true,false)
   or (p_source is not null and not private.qa_sandbox_confirmed_account(p_source,true,false)) then
   return '{"status":"stale"}';
  end if;
  select * into operation from private.apple_access_link_operations where operation_id=p_operation;
  if found then
   if operation.environment is distinct from p_environment or operation.provider_key is distinct from p_key
     or operation.target_holder is distinct from p_target or operation.source_holder is distinct from p_source
     or operation.expected_revision is distinct from p_revision then raise exception 'Apple retry changed'; end if;
   if stored.holder is distinct from p_target or stored.ownership_revision<>operation.resulting_revision or not stored.active then
    return '{"status":"stale"}';
   end if;
   v_status:=operation.status;
  else
   if stored.holder is not null and stored.holder<>p_target and stored.holder is distinct from p_source then return '{"status":"owned_elsewhere"}'; end if;
   if p_source is not null and stored.holder is distinct from p_source then return '{"status":"stale"}'; end if;
   if stored.ownership_revision<>p_revision then return '{"status":"stale"}'; end if;
   -- A deleted former holder is not silently reclaimed. Revocations preserve historical ownership.
   if stored.holder is null and stored.ownership_revision>0 then return '{"status":"owned_elsewhere"}'; end if;
   if stored.holder=p_target then v_status:='already_linked';
   else
    v_status:='linked';v_previous:=stored.holder;
    update private.access_rights set holder=p_target,ownership_revision=ownership_revision+1 where right_id=stored.right_id returning * into stored;
    if v_previous is not null then
     insert into private.access_revocations(holder,environment,right_id,revision) values(v_previous,p_environment,stored.right_id,stored.ownership_revision)
      on conflict(holder,environment,right_id) do update set revision=greatest(private.access_revocations.revision,excluded.revision);
    end if;
   end if;
   if v_status='already_linked' and not stored.active and stored.verified_at>0 and p_data is not null then
    -- Reactivation increments the revision below. Record that same revision for an exact retry.
    stored.ownership_revision:=stored.ownership_revision+1;
   end if;
   -- Operation collision rolls back the whole mutation; exact replay is checked above.
   insert into private.apple_access_link_operations(operation_id,environment,provider_key,target_holder,source_holder,expected_revision,resulting_revision,status)
    values(p_operation,p_environment,p_key,p_target,p_source,p_revision,stored.ownership_revision,v_status);
  end if;
 end if;
 if p_data is null then
  if stored.verified_at=0 then
   insert into private.access_lifecycle_events values(p_environment,encode(sha256(uuid_send(gen_random_uuid())),'hex'),clock_timestamp(),'apple','lifetime','purchase')
    on conflict do nothing;
  end if;
  update private.access_rights set active=true,verified_at=v_now where right_id=stored.right_id returning * into stored;
 else
  v_term:=case when p_data->>'product'='still_pro_monthly' then 'monthly' else 'yearly' end;
  v_event:=v_now;
  if (observation.period_transaction,stored.provider_product,stored.expires_at,stored.auto_renew,stored.billing_retry,stored.active,observation.period_refunded)
     is distinct from (p_data->>'transaction',p_data->>'product',(p_data->>'expiresAt')::bigint,(p_data->>'autoRenew')::boolean,
        (p_data->>'billingRetry')::boolean,p_active,(p_data->>'refunded')::boolean) then
   v_kind:=case when (p_data->>'refunded')::boolean then 'refund'
    when not p_active then 'expiry'
    when (p_data->>'billingRetry')::boolean then 'billing_failure'
    when observation.period_transaction is distinct from p_data->>'transaction' then
     case when (p_data->>'renewal')::boolean then 'renewal' else 'purchase' end
    when not (p_data->>'autoRenew')::boolean and stored.auto_renew then 'cancellation' end;
   if v_kind in ('purchase','renewal') then v_event:=(p_data->>'purchasedAt')::bigint;
   elsif v_kind='expiry' then v_event:=(p_data->>'expiresAt')::bigint; end if;
   if v_kind is not null then
    insert into private.access_lifecycle_events values(p_environment,
    encode(sha256(convert_to(jsonb_build_array('apple',p_key,p_data->>'transaction',p_data->>'expiresAt',
      p_data->>'autoRenew',p_data->>'billingRetry',p_data->>'signedAt')::text,'UTF8')),'hex'),
    to_timestamp(v_event/1000.0),'apple',v_term,v_kind) on conflict do nothing;
   end if;
  end if;
  update private.apple_access_observations set product_id=p_data->>'product',period_transaction=p_data->>'transaction',
    period_start=(p_data->>'purchasedAt')::bigint,period_signed=(p_data->>'signedAt')::bigint,period_refunded=(p_data->>'refunded')::boolean
   where right_id=stored.right_id;
  update private.access_rights set active=p_active,verified_at=v_now,provider_product=p_data->>'product',
    expires_at=(p_data->>'expiresAt')::bigint,auto_renew=(p_data->>'autoRenew')::boolean,billing_retry=(p_data->>'billingRetry')::boolean,
    ownership_revision=ownership_revision+case when active<>p_active and verified_at>0 and holder is not null and v_status<>'linked' then 1 else 0 end
   where right_id=stored.right_id returning * into stored;
  if not p_active then
   if stored.holder is not null then
    insert into private.access_revocations(holder,environment,right_id,revision) values(stored.holder,p_environment,stored.right_id,stored.ownership_revision)
     on conflict(holder,environment,right_id) do update set revision=greatest(private.access_revocations.revision,excluded.revision);
   end if;
   return '{"status":"revoked"}';
  end if;
 end if;
 return jsonb_build_object('status',v_status,'issuer_time',v_now,'right',jsonb_build_object(
  'right',stored.right_id,'holder',coalesce(p_target,stored.right_id),'revision',stored.ownership_revision,'verified_at',v_now));
end;
$$;

create or replace function private.commit_apple_access_observation_core(
 p_key text,p_environment text,p_token uuid,p_active boolean,p_target uuid,p_operation uuid,p_revision bigint,p_source uuid
) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 return private.apply_apple_observation_core(p_key,p_environment,p_token,p_active,p_target,p_operation,p_revision,p_source,null);
end;
$$;

create or replace function private.confirm_apple_access_observation_core(p_key text,p_environment text,p_token uuid,p_right uuid,p_holder uuid,p_revision bigint,p_verified bigint) returns boolean
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 return exists(select 1 from private.apple_access_observations o join private.access_rights r on r.right_id=o.right_id
  where o.provider_key=p_key and o.environment=p_environment and o.token=p_token and o.deadline>clock_timestamp()
   and r.active and (r.term='lifetime' or r.expires_at>extract(epoch from clock_timestamp())*1000)
   and r.right_id=p_right and r.ownership_revision=p_revision and r.verified_at=p_verified
   and (p_holder=r.right_id or p_holder=r.holder));
end;
$$;

create or replace function private.read_linked_apple_transactions_core(p_holder uuid,p_environment text) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
 if p_holder is null or p_environment is null or p_environment not in ('sandbox','production') then raise exception 'invalid Apple account scope'; end if;
 return coalesce((select jsonb_agg(item) from (select jsonb_build_object(
  'key',o.provider_key,'environment',o.environment,'bundleId',o.bundle_id,'productId',r.provider_product,
  'originalTransactionId',o.original_transaction_id,'transactionId',o.original_transaction_id,'active',true) as item
  from private.apple_access_observations o join private.access_rights r on r.right_id=o.right_id
  where r.holder=p_holder and r.environment=p_environment and (r.active or r.term='subscription') and r.provider_source='apple'
  order by r.right_id limit 17) source),'[]'::jsonb);
end;
$$;

create function public.commit_apple_subscription_observation(p_key text,p_token uuid,p_active boolean,p_target uuid,p_operation uuid,p_revision bigint,p_source uuid,p_data jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform private.production_checkout_session();
 if p_data is null then raise exception 'Apple period required'; end if;
 return private.apply_apple_observation_core(p_key,'production',p_token,p_active,p_target,p_operation,p_revision,p_source,p_data);
end;
$$;

create function public.qa_sandbox_commit_apple_subscription(p_key text,p_token uuid,p_active boolean,p_target uuid,p_operation uuid,p_revision bigint,p_source uuid,p_data jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare subject uuid;
begin
 perform private.qa_sandbox_session();
 if p_data is null then raise exception 'Apple period required'; end if;
 if p_active then
  for subject in select distinct holder from unnest(array[p_target,p_source]) holder where holder is not null order by holder loop
   perform private.qa_sandbox_subject(subject,true);
  end loop;
 end if;
 return private.apply_apple_observation_core(p_key,'sandbox',p_token,p_active,p_target,p_operation,p_revision,p_source,p_data);
end;
$$;

-- No account or payment record ever comes from the App Review store. A subscription
-- can recover after an expired period. The original lifetime tombstone remains final.
create function public.commit_apple_sandbox_review_subscription(p_key text,p_token uuid,p_active boolean,p_data jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.apple_sandbox_review_access%rowtype;
 v_now bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
begin
 perform private.production_checkout_session();
 select * into stored from private.apple_sandbox_review_access where provider_key=p_key for update;
 if not found or p_token is null or stored.token<>p_token or stored.deadline<=clock_timestamp()
  or stored.product_id='still_pro_v3' then return '{"status":"stale"}'; end if;
 if not private.valid_apple_period(p_data,p_active,v_now) then raise exception 'invalid Apple review period'; end if;
 if stored.period_signed>(p_data->>'signedAt')::bigint or stored.period_start>(p_data->>'purchasedAt')::bigint
  or (stored.revoked and not (p_data->>'refunded')::boolean and (stored.period_transaction=p_data->>'transaction'
   or stored.period_start>=(p_data->>'purchasedAt')::bigint)) then return '{"status":"stale"}'; end if;
 update private.apple_sandbox_review_access set product_id=p_data->>'product',period_transaction=p_data->>'transaction',
  period_start=(p_data->>'purchasedAt')::bigint,period_signed=(p_data->>'signedAt')::bigint,revoked=(p_data->>'refunded')::boolean,
  active=p_active,expires_at=(p_data->>'expiresAt')::bigint,verified_at=v_now,
  revision=revision+case when active<>p_active and verified_at>0 then 1 else 0 end
  where provider_key=p_key returning * into stored;
 if not p_active then return '{"status":"revoked"}'; end if;
 return jsonb_build_object('status','verified','issuer_time',v_now,'right',jsonb_build_object(
  'right',stored.right_id,'holder',stored.right_id,'revision',stored.revision,'verified_at',v_now));
end;
$$;

create or replace function public.commit_apple_sandbox_review_observation(p_key text,p_token uuid,p_active boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare stored private.apple_sandbox_review_access%rowtype;
 v_now bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
begin
 if session_user<>'still_entitlement_writer' and not pg_catalog.pg_has_role(session_user,current_user,'USAGE') then
  raise exception 'production server role required' using errcode='42501';
 end if;
 select * into stored from private.apple_sandbox_review_access where provider_key=p_key for update;
 if not found or p_token is null or stored.token<>p_token or stored.deadline<=clock_timestamp() then
  return '{"status":"stale"}';
 end if;
 if stored.product_id<>'still_pro_v3' then raise exception 'Apple review period required'; end if;
 if p_active is null then raise exception 'invalid Apple review observation'; end if;
 -- A canonical refund is terminal even when it was the first observation.
 if not p_active or stored.revoked then
  update private.apple_sandbox_review_access set active=false,revoked=true,
   revision=revision+case when revoked then 0 else 1 end,verified_at=greatest(verified_at,v_now)
   where provider_key=p_key;
  return '{"status":"revoked"}';
 end if;
 update private.apple_sandbox_review_access set active=true,verified_at=greatest(verified_at,v_now)
  where provider_key=p_key returning * into stored;
 return jsonb_build_object('status','verified','issuer_time',stored.verified_at,'right',jsonb_build_object(
  'right',stored.right_id,'holder',stored.right_id,'revision',stored.revision,'verified_at',stored.verified_at));
end;
$$;

create or replace function public.confirm_apple_sandbox_review_observation(p_key text,p_token uuid,p_right uuid,p_revision bigint,p_verified bigint)
returns boolean language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 if session_user<>'still_entitlement_writer' and not pg_catalog.pg_has_role(session_user,current_user,'USAGE') then
  raise exception 'production server role required' using errcode='42501';
 end if;
 return exists(select 1 from private.apple_sandbox_review_access
  where provider_key=p_key and token=p_token and deadline>clock_timestamp() and active and not revoked
   and (product_id='still_pro_v3' or expires_at>extract(epoch from clock_timestamp())*1000)
   and right_id=p_right and revision=p_revision and verified_at=p_verified);
end;
$$;

revoke all on function private.valid_apple_period(jsonb,boolean,bigint),
 private.apply_apple_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)
 from public,anon,authenticated,service_role,still_entitlement_writer,still_qa_sandbox_writer;
grant execute on function private.valid_apple_period(jsonb,boolean,bigint),
 private.apply_apple_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb) to still_qa_sandbox_owner;
revoke all on function public.start_apple_backup_trial(uuid,text),
 public.commit_apple_subscription_observation(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb),
 public.commit_apple_sandbox_review_subscription(text,uuid,boolean,jsonb)
 from public,anon,authenticated,service_role,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.start_apple_backup_trial(uuid,text),
 public.commit_apple_subscription_observation(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb),
 public.commit_apple_sandbox_review_subscription(text,uuid,boolean,jsonb) to still_entitlement_writer;
grant still_qa_sandbox_owner to postgres;
grant create on schema public to still_qa_sandbox_owner;
alter function public.qa_sandbox_start_apple_backup_trial(uuid,text) owner to still_qa_sandbox_owner;
alter function public.qa_sandbox_commit_apple_subscription(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb) owner to still_qa_sandbox_owner;
revoke all on function public.qa_sandbox_start_apple_backup_trial(uuid,text),
 public.qa_sandbox_commit_apple_subscription(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)
 from public,anon,authenticated,service_role,still_entitlement_writer;
grant execute on function public.qa_sandbox_start_apple_backup_trial(uuid,text),
 public.qa_sandbox_commit_apple_subscription(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb) to still_qa_sandbox_writer,still_qa_sandbox_owner;
revoke create on schema public from still_qa_sandbox_owner;
revoke still_qa_sandbox_owner from postgres;

-- Keep the existing analytics role, scope, erasure, claim lease and random event IDs.
-- The checkout ledger supplies the term. Legacy lifetime claims keep their original shape.
-- App Review access never enters optional personal purchase reporting.
create or replace function private.analytics_claim_purchase(p_holder uuid,p_origin text) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare subject uuid; candidate record; kind text; token uuid:=gen_random_uuid();
begin
 perform private.purchase_analytics_session();
 if p_origin is null or p_origin !~ '^[0-9a-f]{64}$' then return null; end if;
 perform 1 from auth.users where id=p_holder and deleted_at is null and email_confirmed_at is not null
  and (banned_until is null or banned_until<=clock_timestamp()) for share;
 if not found then return null; end if;
 select subject_id into subject from private.analytics_subjects
  where user_id=p_holder and origin_key=private.analytics_origin_key(decode(p_origin,'hex'))
   and epoch=0 and retired_at is null for share;
 if subject is null then return null; end if;
 select a.*,o.paid_at,o.updated_at,o.status,o.term into candidate
  from private.purchase_analytics_attribution a join private.production_purchase_operations o using(operation_id)
  where not exists(select from private.review_trial_subjects where holder=p_holder)
   and a.subject_id=subject and o.holder=p_holder and o.environment='production'
   and o.stripe_session_id ~ '^cs_live_[A-Za-z0-9_]{1,240}$' and o.paid_at is not null
   and (a.claim_until is null or a.claim_until<=clock_timestamp())
   and (a.sale_reported_at is null or (o.status='refunded' and a.refunded_at is not null and a.refund_reported_at is null))
  order by o.paid_at,a.operation_id limit 1 for update of a skip locked;
 if not found then return null; end if;
 kind:=case when candidate.sale_reported_at is null then 'purchase_recorded' else 'purchase_refunded' end;
 update private.purchase_analytics_attribution set claim_event=kind,claim_token=token,
  claim_until=clock_timestamp()+interval '10 seconds' where operation_id=candidate.operation_id;
 return jsonb_build_object('operation',candidate.operation_id,'token',token,'subject',subject,'event',kind,
  'id',case kind when 'purchase_recorded' then candidate.sale_id else candidate.refund_id end,
  'at',case kind when 'purchase_recorded' then candidate.paid_at else candidate.refunded_at end,
  'surface',candidate.surface,'appVersion',candidate.app_version)
  ||case when kind='purchase_recorded' and candidate.term<>'lifetime' then jsonb_build_object('term',candidate.term)
    else '{}'::jsonb end;
end $$;

create or replace function private.analytics_purchase_current(p_holder uuid,p_origin text,p_operation uuid,p_token uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$ begin
 perform private.purchase_analytics_session();
 if p_origin is null or p_origin !~ '^[0-9a-f]{64}$' then return false; end if;
 return exists(select 1 from private.purchase_analytics_attribution a
  join private.analytics_subjects s using(subject_id)
  join private.production_purchase_operations o using(operation_id)
  join auth.users u on u.id=s.user_id
  where not exists(select from private.review_trial_subjects where holder=p_holder)
   and a.operation_id=p_operation and a.claim_token=p_token and a.claim_until>clock_timestamp()
   and s.user_id=p_holder and s.retired_at is null and s.origin_key=private.analytics_origin_key(decode(p_origin,'hex'))
   and o.holder=p_holder and o.environment='production' and u.deleted_at is null
   and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until<=clock_timestamp()));
end $$;

create or replace function private.apple_analytics_scope(p_origin text,p_holder uuid,p_index integer) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare k bytea; subject uuid;
begin
 perform private.apple_analytics_session();
 if p_origin is null or p_origin !~ '^[0-9a-f]{64}$' then raise exception 'invalid scope'; end if;
 k:=private.analytics_origin_key(decode(p_origin,'hex'));
 perform pg_advisory_xact_lock(hashtextextended(encode(k,'hex'),170017));
 if exists(select 1 from private.analytics_erasure_jobs where scope='device' and scope_key=k) then
  raise exception 'retired scope';
 end if;
 if p_holder is null then
  if p_index is null or p_index not between 0 and 255 then raise exception 'invalid scope'; end if;
  return null;
 end if;
 if p_index is not null then raise exception 'invalid scope'; end if;
 if exists(select from private.review_trial_subjects where holder=p_holder) then
  raise exception 'unavailable scope' using errcode='42501';
 end if;
 perform 1 from auth.users where id=p_holder and deleted_at is null and email_confirmed_at is not null
  and (banned_until is null or banned_until<=clock_timestamp()) for share;
 if not found then raise exception 'unavailable scope'; end if;
 select subject_id into subject from private.analytics_subjects where user_id=p_holder
  and origin_key=k and epoch=0 and retired_at is null for share;
 if subject is null then raise exception 'unavailable scope'; end if;
 return subject;
end $$;

create or replace function private.apple_analytics_commit(p_hash text,p_origin text,p_holder uuid,p_index integer,p_project text,p_tx jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare a private.apple_purchase_analytics%rowtype; state jsonb; paid bigint; refund bigint;
begin
 state:=private.apple_analytics_read(p_hash,p_origin,p_holder,p_index,p_project);
 if state is null then return null; end if;
 select * into a from private.apple_purchase_analytics where capability_hash=p_hash;
 if jsonb_typeof(p_tx) is distinct from 'object' or not(p_tx ?& array['key','environment','bundleId','productId','originalTransactionId','transactionId','active','purchasedAt'])
  or p_tx->>'environment' is distinct from 'production' or p_tx->>'productId' is null
  or p_tx->>'productId' not in ('still_pro_v3','still_pro_monthly','still_pro_yearly')
  or (p_tx->>'productId'<>'still_pro_v3' and p_tx->>'transactionId'<>p_tx->>'originalTransactionId')
  or exists(select from jsonb_object_keys(p_tx) k where k not in
    ('key','environment','bundleId','productId','originalTransactionId','transactionId','active','purchasedAt','fullRefundAt'))
  or jsonb_typeof(p_tx->'active') is distinct from 'boolean'
  or p_tx->>'bundleId' is null or p_tx->>'key' is null or p_tx->>'transactionId' is null
  or p_tx->>'originalTransactionId' is null or p_tx->>'purchasedAt' is null
  or p_tx ? 'localOnly' or p_tx->>'key' !~ '^[0-9a-f]{64}$'
  or p_tx->>'transactionId' !~ '^[1-9][0-9]{0,39}$'
  or p_tx->>'originalTransactionId' !~ '^[1-9][0-9]{0,39}$'
  or p_tx->>'purchasedAt' !~ '^[0-9]{1,16}$' then return null; end if;
 paid:=(p_tx->>'purchasedAt')::bigint;
 if a.transaction_key is null then
  if p_tx->>'active' is distinct from 'true' or paid<extract(epoch from a.prepared_at)*1000
   or paid>extract(epoch from a.expires_at)*1000 or paid>extract(epoch from clock_timestamp())*1000 then return null; end if;
  begin
   update private.apple_purchase_analytics set transaction_key=p_tx->>'key',transaction=p_tx,purchased_at=paid
    where capability_hash=p_hash;
  exception when unique_violation then return null; end;
 elsif a.transaction_key<>p_tx->>'key' or a.transaction->>'transactionId'<>p_tx->>'transactionId'
  or a.transaction->>'bundleId'<>p_tx->>'bundleId' or a.transaction->>'productId'<>p_tx->>'productId'
  or a.transaction->>'originalTransactionId'<>p_tx->>'originalTransactionId' or a.purchased_at<>paid then return null;
 end if;
 if p_tx->>'fullRefundAt' ~ '^[0-9]{1,16}$' then
  refund:=(p_tx->>'fullRefundAt')::bigint;
  if refund>=paid and refund<=extract(epoch from clock_timestamp())*1000 then
   update private.apple_purchase_analytics set refunded_at=coalesce(refunded_at,refund) where capability_hash=p_hash;
  end if;
 end if;
 return private.apple_analytics_read(p_hash,p_origin,p_holder,p_index,p_project);
end $$;


-- Only confirmed checkout transitions record web lifetime purchases. Metadata refreshes,
-- transfers of an existing right and later replays cannot count as new payments.
create function private.record_lifetime_checkout() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
 event_kind text;
begin
 if new.term<>'lifetime' or old.status=new.status then return null; end if;
 if new.environment='production' and exists(select from private.review_trial_subjects where holder=new.holder)
 then return null; end if;
 if new.status='refunded' then event_kind:='refund';
 elsif old.paid_at is null and new.paid_at is not null then event_kind:='purchase';
 else return null; end if;
 insert into private.access_lifecycle_events(environment,event_key,occurred_at,channel,term,kind)
  values(new.environment,encode(sha256(uuid_send(new.operation_id)),'hex'),new.updated_at,'web','lifetime',event_kind)
  on conflict do nothing;
 return null;
end;
$$;
revoke all on function private.record_lifetime_checkout() from public,anon,authenticated,service_role,
 still_entitlement_writer,still_qa_sandbox_owner,still_qa_sandbox_writer;
create trigger record_lifetime_checkout after update of status on private.production_purchase_operations
 for each row execute function private.record_lifetime_checkout();
create trigger record_lifetime_checkout after update of status on private.qa_sandbox_purchase_operations
 for each row execute function private.record_lifetime_checkout();

-- Migration 0031. Installation creates no cron job and binds no target.
create table private.cancellation_retry_target (
 singleton boolean primary key check (singleton),
 project_ref text not null check (project_ref collate "C" ~ '^[a-z]{20}$')
);
create table private.cancellation_retry_nonce (
 singleton boolean primary key check (singleton),
 token_hash bytea not null check (octet_length(token_hash)=32),
 expires_at timestamptz not null check (isfinite(expires_at))
);
alter table private.cancellation_retry_target enable row level security;
alter table private.cancellation_retry_nonce enable row level security;
revoke all on private.cancellation_retry_target,private.cancellation_retry_nonce
 from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;

-- The token is compared and spent by one DELETE. Concurrent consumers cannot both win.
create function public.consume_cancellation_retry(p_token text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
 if p_token is null or octet_length(p_token)<>64 or p_token collate "C" !~ '^[0-9a-f]{64}$' then return false; end if;
 delete from private.cancellation_retry_nonce
 where singleton and expires_at>clock_timestamp() and token_hash=sha256(convert_to(p_token,'UTF8'));
 return found;
end $$;
revoke all on function public.consume_cancellation_retry(text)
 from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function public.consume_cancellation_retry(text) to still_entitlement_writer;

-- pg_net briefly queues request headers until delivery. Refuse to send if application roles
-- could see or redirect a queued request, including through a PUBLIC or column-level grant.
create function private.cancellation_retry_transport_ready() returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare q oid := to_regclass('net.http_request_queue');
begin
 if q is null then return false; end if;
 return (select count(*)=4 from pg_depend d join pg_extension e on e.oid=d.refobjid
   where d.refclassid='pg_extension'::regclass and d.deptype='e' and d.objsubid=0 and
    ((e.extname='pg_net' and
       ((d.classid='pg_class'::regclass and d.objid=q) or
        (d.classid='pg_proc'::regclass and d.objid=to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)'))))
    or (e.extname='pg_cron' and
       ((d.classid='pg_class'::regclass and d.objid=to_regclass('cron.job')) or
        (d.classid='pg_proc'::regclass and d.objid=to_regprocedure('cron.schedule(text,text,text)'))))))
  and not exists(select from pg_roles r
    where (r.rolname in ('anon','authenticated','service_role') or left(r.rolname,6)='still_')
      and (has_any_column_privilege(r.oid,q,'SELECT,INSERT,UPDATE')
        or has_table_privilege(r.oid,q,'DELETE,TRUNCATE,TRIGGER')
        or has_schema_privilege(r.oid,'net','CREATE') or has_schema_privilege(r.oid,'cron','CREATE')));
end $$;

-- Only the protected runner may set the project ref. No hostname, path or query is accepted.
create function private.cancellation_retry_active(p_project_ref text) returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
 if not private.cancellation_retry_transport_ready() then return false; end if;
 return exists(select from private.cancellation_retry_target where singleton and project_ref=p_project_ref)
  and (select count(*)=1 and bool_and(active is true and username='postgres' and database=current_database()
     and schedule='*/15 * * * *' and command='select private.dispatch_cancellation_retry()')
   from cron.job where jobname='still-retry-web-cancellations');
end $$;

create function private.activate_cancellation_retry(p_project_ref text) returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
 if current_user<>'postgres' or p_project_ref is null or p_project_ref collate "C" !~ '^[a-z]{20}$'
  or not private.cancellation_retry_transport_ready() then raise exception 'cancellation_retry_not_ready'; end if;
 insert into private.cancellation_retry_target(singleton,project_ref) values(true,p_project_ref)
  on conflict(singleton) do nothing;
 if not exists(select from private.cancellation_retry_target where singleton and project_ref=p_project_ref for update)
  then raise exception 'cancellation_retry_target_mismatch'; end if;
 if not exists(select from cron.job where jobname='still-retry-web-cancellations') then
  perform cron.schedule('still-retry-web-cancellations','*/15 * * * *','select private.dispatch_cancellation_retry()');
 end if;
 if not private.cancellation_retry_active(p_project_ref) then raise exception 'cancellation_retry_schedule_mismatch'; end if;
 return true;
end $$;

-- A fresh token is generated only for committed pending work. The pg_net enqueue and digest
-- commit together. Failure rolls both back and the next scheduled invocation can try again.
create function private.dispatch_cancellation_retry() returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare target text; token text; request_id bigint;
begin
 delete from private.cancellation_retry_nonce where expires_at<=clock_timestamp();
 if not exists(select from private.pending_subscription_cancellations) then return false; end if;
 select project_ref into target from private.cancellation_retry_target where singleton for update skip locked;
 if target is null or target collate "C" !~ '^[a-z]{20}$' or not private.cancellation_retry_active(target)
    or exists(select from private.cancellation_retry_nonce) then return false; end if;
 token:=encode(extensions.gen_random_bytes(32),'hex');
 insert into private.cancellation_retry_nonce(singleton,token_hash,expires_at)
  values(true,sha256(convert_to(token,'UTF8')),clock_timestamp()+interval '2 minutes');
 request_id:=net.http_post(
  url:='https://'||target||'.supabase.co/functions/v1/retry-web-cancellations',
  body:='{}'::jsonb,params:='{}'::jsonb,
  headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||token),
  timeout_milliseconds:=60000);
 if request_id is null or request_id<1 then raise exception 'cancellation_retry_enqueue_failed'; end if;
 return true;
exception when others then
 -- Never place an extension error with request metadata into cron.job_run_details.
 raise exception 'cancellation_retry_dispatch_failed' using errcode='55000';
end $$;
revoke all on function private.cancellation_retry_transport_ready(), private.cancellation_retry_active(text),
 private.activate_cancellation_retry(text), private.dispatch_cancellation_retry()
 from public,anon,authenticated,service_role,still_entitlement_writer,still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;

commit;
