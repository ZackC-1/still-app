begin;
-- Run before the concurrent writer tests, with only the 0030 seed and the migration applied.
do $$
declare
 h uuid := '00310000-0000-4000-8000-000000000005';
 expired uuid := '00310000-0000-4000-8000-000000000006';
 candidate uuid;
 result jsonb;
 trial uuid;
 started bigint;
begin
 if exists(select from private.access_rights where term is distinct from 'lifetime' or expires_at is not null
  or auto_renew is not null or billing_retry is not null)
  or (select count(*) from private.access_rights where provider_key in
   (repeat('31',32),repeat('32',32),repeat('33',32),repeat('34',32),repeat('35',32)))<>5 then
  raise exception 'historical right lost or reclassified';
 end if;
 result:=public.production_read_checkout_operation('00310000-0000-4000-8000-000000000011','00310000-0000-4000-8000-000000000001');
 if (select array_agg(k order by k) from jsonb_object_keys(result) k) is distinct from
   array['configuration_hash','created_at','creation_started_at','environment','holder','operation_id','paid_at','status','stripe_session_id','updated_at']
 then raise exception 'shipped lifetime checkout response changed'; end if;
 begin
  update private.access_rights set term='subscription' where provider_key=repeat('31',32);
  raise exception 'lifetime downgrade allowed';
 exception when sqlstate 'PT409' then null;
 end;
 begin
  update private.access_rights set expires_at=12345 where provider_key=repeat('32',32);
  raise exception 'lifetime expiry allowed';
 exception when sqlstate 'PT409' then null;
 end;
 update private.access_rights set active=true, verified_at=104, ownership_revision=1 where provider_key=repeat('33',32);
 if not exists(select from private.access_rights where provider_key=repeat('33',32) and active and verified_at=104 and ownership_revision=1) then
  raise exception 'Apple activation lost';
 end if;
 insert into private.access_rights(environment,provider_key,provider_product,holder,active,verified_at,term,expires_at,auto_renew,billing_retry)
 values ('production',repeat('37',32),'still_pro_monthly',expired,true,10,'subscription',100,false,false);
 foreach candidate in array array['00310000-0000-4000-8000-000000000001'::uuid,
   '00310000-0000-4000-8000-000000000002','00310000-0000-4000-8000-000000000003',
   '00310000-0000-4000-8000-000000000004',expired] loop
  if public.read_account_rights(candidate,'production')->>'trial' <> 'used' then raise exception 'offered trial to past owner'; end if;
  begin
   perform public.start_account_trial(candidate,'production');
   raise exception 'trial admitted despite history';
  exception when sqlstate 'PT409' then null;
  end;
 end loop;
 -- A past trial is still used after its proof expires, and the old dates cannot be extended.
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at,term,expires_at)
 values ('production',repeat('3a',32),'still_pro_v3','still',expired,true,1,'trial',2592000001);
 result:=public.read_account_rights(expired,'production');
 if result->>'trial' is distinct from 'used' or result->'rights' is distinct from '[]'::jsonb then
  raise exception 'expired grants returned as current';
 end if;
 begin
  update private.access_rights set verified_at=2,expires_at=2592000002 where provider_key=repeat('3a',32);
  raise exception 'trial extension allowed';
 exception when sqlstate 'PT409' then null;
 end;
 if public.read_account_rights(h,'production')->>'trial' is distinct from 'never' then raise exception 'first start blocked'; end if;
 result:=public.start_account_trial(h,'production');
 trial:=(result#>>'{rights,0,right}')::uuid;
 started:=(result#>>'{rights,0,verified_at}')::bigint;
 if result->'counted' is distinct from 'true'::jsonb or result->>'trial' is distinct from 'running' or trial is null or started is null
   or (result#>>'{rights,0,expires_at}')::bigint is distinct from started+2592000000
   or abs(started-floor(extract(epoch from clock_timestamp())*1000))>5000
   or not exists(select from private.access_rights where right_id=trial and provider_source='still'
    and provider_key=encode(sha256(convert_to('["still-trial","production","'||h||'"]','UTF8')),'hex')) then
  raise exception 'incorrect server trial';
 end if;
 begin
  perform public.start_account_trial(h,'production');
  raise exception 'duplicate trial';
 exception when sqlstate 'PT409' then null;
 end;
 insert into private.access_rights(environment,provider_key,provider_product,holder,active,verified_at)
 values ('production',repeat('38',32),'still_pro_v3',h,true,101);
 insert into private.access_rights(environment,provider_key,provider_product,holder,active,verified_at,term,expires_at,auto_renew,billing_retry)
 values ('production',repeat('39',32),'still_pro_yearly',h,true,10,'subscription',100,false,false);
 result:=public.read_account_rights(h,'production');
 if jsonb_array_length(result->'rights')<>2 or result#>>'{rights,0,term}' is distinct from 'lifetime'
   or result#>>'{rights,1,term}' is distinct from 'trial' then raise exception 'incorrect current union'; end if;
 result:=public.commit_access_observation(h,'production',public.begin_access_observation(h,'production'),'[]'::jsonb);
 if jsonb_array_length(result->'rights')<>1 or result#>>'{rights,0,right}' is distinct from
   (select right_id::text from private.access_rights where provider_key=repeat('38',32)) then raise exception 'legacy proof leaked a dated right'; end if;
 -- Store a live subscription independently of the lifetime right and trial.
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at,term,expires_at,auto_renew,billing_retry)
 values ('production',repeat('3b',32),'still_pro_yearly','apple',h,true,started,'subscription',started+1000000,true,false);
 result:=public.read_account_rights(h,'production');
 if jsonb_array_length(result->'rights')<>2 or result#>>'{rights,1,provider_product}' is distinct from 'still_pro_yearly'
   or result#>>'{rights,1,auto_renew}' is distinct from 'true' or result#>>'{rights,1,billing_retry}' is distinct from 'false' then
  raise exception 'subscription terms missing';
 end if;
 if (select count(*) from private.access_lifecycle_events where kind='trial_started')<>1 then raise exception 'missing trial start'; end if;
 insert into private.access_lifecycle_events select * from private.access_lifecycle_events on conflict do nothing;
 if (select count(*) from private.access_lifecycle_events where kind='trial_converted')<>1
   or not exists(select from private.access_lifecycle_events where kind='trial_converted' and channel='apple' and term='yearly'
    and event_key=encode(sha256(uuid_send(trial)),'hex')) then raise exception 'missing or duplicate trial conversion'; end if;
 if exists(select from information_schema.columns where table_schema='private'
  and table_name in ('access_lifecycle_events','pending_subscription_cancellations')
  and column_name in ('holder','user_id','email','provider_key')) then raise exception 'identity in ledger'; end if;
 delete from auth.users where id=h;
 if exists(select from private.access_rights where right_id=trial)
  or not exists(select from private.access_rights where provider_key=repeat('3b',32) and holder is null and active)
  or (select count(*) from private.access_rights where provider_key in (repeat('38',32),repeat('39',32)) and holder is null and not active)<>2
  or (select count(*) from private.access_lifecycle_events where kind='trial_started')<>1 then
  raise exception 'wrong deletion or retention';
 end if;
end;
$$;

-- Only the configured and verified review account may reset a trial.
do $$
declare
 h uuid:='00310000-0000-4000-8000-000000000091';
 other_user uuid:='00310000-0000-4000-8000-000000000092';
 mail text:='review-terms@example.invalid';
 digest text:=encode(sha256(convert_to(mail,'UTF8')),'hex');
 original jsonb;
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,mail,now()),(other_user,'other-terms@example.invalid',now());
 perform public.start_account_trial(h,'production');
 perform public.start_account_trial(other_user,'production');
 begin
  perform public.reset_review_account_trial(other_user,digest);
  raise exception 'review mismatch permitted';
 exception when sqlstate '42501' then null;
 end;
 perform public.reset_review_account_trial(h,digest);
 if public.read_account_rights(h,'production')->>'trial'<>'never'
  or public.read_account_rights(other_user,'production')->>'trial'<>'running' then
  raise exception 'incorrect review reset scope';
 end if;
 if public.start_account_trial(h,'production')->'counted' is distinct from 'false'::jsonb then
  raise exception 'review device was told to emit a start';
 end if;
 if exists(select from private.access_lifecycle_events e join private.access_rights r
   on e.event_key=encode(sha256(uuid_send(r.right_id)),'hex') where r.holder=h and r.term='trial') then
  raise exception 'review trials counted as real starts';
 end if;
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at)
  values('production',repeat('9a',32),'still_sync','revenuecat',h,true,101);
 select to_jsonb(r) into strict original from private.access_rights r where provider_key=repeat('9a',32);
 perform public.reset_review_account_trial(h,digest);
 if (select to_jsonb(r) from private.access_rights r where provider_key=repeat('9a',32)) is distinct from original
  or exists(select from private.access_rights where holder=h and term='trial' and environment='production') then
  raise exception 'review reset changed a paid right or kept the trial';
 end if;
end;
$$;
-- A subscription is its own right. The first observation binds the exact checkout,
-- and stale or duplicate deliveries cannot change the current period twice.
do $$
declare
 h uuid:=gen_random_uuid();
 op uuid:=gen_random_uuid();
 other uuid:=gen_random_uuid();
 sid text:='sub_SyntheticTerms';
 cs text:='cs_live_SyntheticTerms';
 v_start bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 v_end bigint:=v_start+2592000000;
 token uuid;
 stale uuid;
 v_key text;
 paid uuid;
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'terms-processor@example.invalid',now());
 perform public.start_account_trial(h,'production');
 select encode(sha256(uuid_send(right_id)),'hex') into strict v_key from private.access_rights where holder=h and term='trial';
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,term,status,paid_at,creation_started_at)
 values(op,h,repeat('a',64),cs,'monthly','paid_verified',now(),now());
 begin
  insert into private.production_purchase_operations(operation_id,holder,configuration_hash,term)
  values(other,h,repeat('a',64),'yearly');
  raise exception 'second concurrent subscription checkout';
 exception when unique_violation then null;
 end;
 if public.production_read_checkout_operation(op,h)->>'term' is distinct from 'monthly'
    or public.production_read_checkout_operation(op,h) ? 'subscription_ended'
 then raise exception 'recurring checkout receipt changed'; end if;
 stale:=public.production_begin_web_subscription(sid);
 token:=public.production_begin_web_subscription(sid);
 if public.production_commit_web_subscription(stale,op,cs,sid,'cus_SyntheticTerms','monthly',v_start,v_end,true,false,true,false) then
  raise exception 'stale write accepted';
 end if;
 begin
  perform public.production_commit_web_subscription(token,op,cs,sid,'cus_SyntheticTerms','yearly',v_start,v_end,true,false,true,false);
  raise exception 'checkout changed its term';
 exception when sqlstate 'PT409' then null;
 end;
 for n in 1..2 loop
  token:=public.production_begin_web_subscription(sid);
  if not public.production_commit_web_subscription(token,op,cs,sid,'cus_SyntheticTerms','monthly',v_start,v_end,true,false,true,false) then
   raise exception 'no purchase';
  end if;
 end loop;
 if (select count(*) from private.access_lifecycle_events where kind='purchase' and channel='web' and term='monthly')<>1
  or not exists(select from private.access_lifecycle_events where event_key=v_key and kind='trial_converted')
  or exists(select from private.access_rights where holder=h and term='trial' and active)
  or public.production_read_web_subscription(h)->>'subscription_id' is distinct from sid
  or public.production_find_web_subscription(sid)->>'operation_id' is distinct from op::text then
  raise exception 'subscription did not convert exactly once';
 end if;
 for n in 1..2 loop
  token:=public.production_begin_web_subscription(sid);
  perform public.production_commit_web_subscription(token,op,cs,sid,'cus_SyntheticTerms','monthly',v_end,v_end+2592000000,true,false,true,false);
 end loop;
 if (select count(*) from private.access_lifecycle_events where kind='renewal' and channel='web' and term='monthly')<>1 then
  raise exception 'duplicate or missing renewal';
 end if;
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash) values(other,h,repeat('b',64));
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at)
 values('production',repeat('61',32),'still_pro_v3','apple',h,true,v_start) returning right_id into paid;
 if not exists(select from private.pending_subscription_cancellations where subscription_id=sid and not immediate) then
  raise exception 'missing end-of-period cancellation after upgrade';
 end if;
 if public.production_confirm_subscription_cancellation(sid,true) then raise exception 'wrong cancellation acknowledged'; end if;
 delete from auth.users where id=h;
 if not exists(select from private.pending_subscription_cancellations where subscription_id=sid and immediate)
  or public.production_confirm_subscription_cancellation(sid,false)
  or not public.production_confirm_subscription_cancellation(sid,true)
  or not exists(select from private.access_rights where right_id=paid and term='lifetime' and holder is null) then
  raise exception 'deletion failed to escalate safely';
 end if;
end;
$$;
do $$
declare
 h uuid:=gen_random_uuid(); op uuid:=gen_random_uuid(); k text:=repeat('f301',16);
 sid text:='sub_RefundAndRenew'; cs text:='cs_live_RefundAndRenew'; token uuid;
 t bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint-5000;
 obs jsonb; response jsonb;
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'web-renew@example.invalid',now());
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,term,status,paid_at,creation_started_at)
 values(op,h,repeat('a',64),cs,'monthly','paid_verified',now(),now());
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_RefundAndRenew','monthly',t,t+300000,true,false,true,false);
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_RefundAndRenew','monthly',t,t+300000,true,false,false,true);
 if exists(select from private.access_rights where holder=h and active)
   or public.production_read_web_subscription(h)->>'subscription_id' is distinct from sid
   or not exists(select from private.pending_subscription_cancellations where subscription_id=sid and immediate) then
  raise exception 'refunded renewable subscription lost its binding or cancellation';
 end if;
 begin
  insert into private.production_purchase_operations(operation_id,holder,configuration_hash,term)
    values(gen_random_uuid(),h,repeat('d',64),'yearly');
  raise exception 'a refund released the checkout before Stripe stopped billing';
 exception when unique_violation then null;
 end;
 if not public.production_confirm_subscription_cancellation(sid,true) then raise exception 'refund cancellation missing'; end if;
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_RefundAndRenew','monthly',t,t+2000,false,false,false,true);
 if public.production_read_web_subscription(h) is not null then raise exception 'confirmed cancellation still blocks next purchase'; end if;

 op:=gen_random_uuid(); sid:='sub_SwitchAndRetry'; cs:='cs_live_SwitchAndRetry';
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,term,status,paid_at,creation_started_at)
 values(op,h,repeat('b',64),cs,'monthly','paid_verified',now(),now());
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_SwitchAndRetry','monthly',t,t+300000,true,false,true,false);
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_SwitchAndRetry','yearly',t+1000,t+600000,true,false,true,false);
 if public.production_read_web_subscription(h)->>'term' is distinct from 'monthly'
   or not exists(select from private.access_rights where holder=h and provider_product='still_pro_yearly' and active) then
  raise exception 'plan change lost original checkout or failed to update current term';
 end if;
 token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_monthly','401');
 obs:=jsonb_build_object('product','still_pro_monthly','transaction','401','purchasedAt',t,'expiresAt',t+300000,
   'signedAt',t+1000,'autoRenew',true,'billingRetry',false,'refunded',false,'renewal',false);
 response:=public.commit_apple_subscription_observation(k,token,true,h,gen_random_uuid(),0,null,obs);
 if response->>'status' is distinct from 'stale' or exists(select from private.access_rights where holder=h and provider_source='apple') then
  raise exception 'Apple linked over an existing web subscription';
 end if;
 token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_monthly','401');
 response:=public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
 if response->>'status' is distinct from 'verified' then raise exception 'independent Apple device purchase lost'; end if;
 token:=public.production_begin_web_subscription(sid);
 perform public.production_commit_web_subscription(token,op,cs,sid,'cus_SwitchAndRetry','monthly',t+2000,t+3000,true,true,false,false);
 insert into private.access_rights(environment,provider_key,provider_product,provider_source,holder,active,verified_at)
  values('production',repeat('f401',16),'still_pro_v3','apple',h,true,t);
 if not exists(select from private.pending_subscription_cancellations where subscription_id=sid and immediate) then
  raise exception 'lifetime purchase left a failed renewal collecting';
 end if;
end;
$$;
do $$
declare
 h uuid:=gen_random_uuid(); op uuid:=gen_random_uuid(); other uuid:=gen_random_uuid();
 cs text:='cs_live_LatePayment'; sid text:='sub_LatePayment'; customer text:='cus_LatePayment';
 cfg text:=repeat('7',64); facts jsonb; rights_before bigint;
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'detached@example.invalid',now());
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,term,status,creation_started_at)
  values(op,h,cfg,cs,'yearly','session_bound',now()),(other,h,cfg,'cs_live_Protected','lifetime','session_bound',now());
 if public.production_detached_web_checkout(op,cs) is not null
    or public.production_cancel_detached_web_checkout(op,cs,sid,customer,'yearly',cfg) then
  raise exception 'attached checkout exposed to detached path';
 end if;
 delete from auth.users where id=h;
 select count(*) into rights_before from private.access_rights;
 facts:=public.production_detached_web_checkout(op,cs);
 if facts->>'configuration_hash' is distinct from cfg or facts->>'term' is distinct from 'yearly'
    or facts->>'creation_started_at' is null or facts ? 'holder'
    or public.production_detached_web_checkout(other,'cs_live_Protected') is not null
    or public.production_detached_web_checkout(op,'cs_live_Other') is not null
    or public.production_cancel_detached_web_checkout(op,cs,sid,customer,'monthly',cfg)
    or public.production_cancel_detached_web_checkout(op,cs,sid,customer,'yearly',repeat('9',64))
    or public.production_cancel_detached_web_checkout(op,'cs_live_Other',sid,customer,'yearly',cfg) then
  raise exception 'detached payment not scoped';
 end if;
 for i in 1..2 loop
  if not public.production_cancel_detached_web_checkout(op,cs,sid,customer,'yearly',cfg) then
   raise exception 'late checkout was not queued';
  end if;
 end loop;
 if public.production_cancel_detached_web_checkout(op,cs,'sub_Other',customer,'yearly',cfg)
   or public.production_cancel_detached_web_checkout(op,cs,sid,'cus_Other','yearly',cfg)
   or (select count(*) from private.access_rights)<>rights_before
   or not exists(select from private.production_purchase_operations where operation_id=op and holder is null and status='paid_verified')
   or not public.production_confirm_subscription_cancellation(sid,true)
   or public.production_confirm_subscription_cancellation(sid,true) then
  raise exception 'late payment duplicated, granted access or changed binding';
 end if;
 h:=gen_random_uuid(); op:=gen_random_uuid();
 insert into auth.users(id,email,email_confirmed_at) values(h,'unbound@example.invalid',now());
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,term,creation_started_at)
 values(op,h,cfg,'monthly',now());
 delete from auth.users where id=h;
 if public.production_detached_web_checkout(op,'cs_live_Claimed') is null
    or not public.production_cancel_detached_web_checkout(op,'cs_live_Claimed','sub_Claimed',customer,'monthly',cfg)
    or public.production_cancel_detached_web_checkout(op,'cs_live_Rebound','sub_Claimed',customer,'monthly',cfg) then
  raise exception 'unbound payment failed to pin the recovered Session';
 end if;
end;
$$;
-- Disposable 0031 rehearsal only. Include inside the rollback transaction.
do $$
declare
 h uuid:='00310000-0000-4000-8000-000000000093';
 other_user uuid:='00310000-0000-4000-8000-000000000094';
 result jsonb;
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'export-terms@example.invalid',now()),
  (other_user,'other-export-terms@example.invalid',now());
 if public.export_account_rights(h)->'rights' is distinct from '[]'::jsonb then raise exception 'nonempty rights'; end if;
 insert into private.access_rights(environment,provider_key,provider_source,provider_product,holder,term,
  verified_at,expires_at,active,auto_renew,billing_retry) values
  ('production',repeat('a1',32),'still','still_pro_v3',h,'trial',1000,2592001000,true,null,null),
  ('production',repeat('a2',32),'revenuecat','still_sync',h,'lifetime',2000,null,true,null,null),
  ('production',repeat('a3',32),'revenuecat','still_pro_yearly',h,'subscription',3000,4102444800000,true,false,false),
  ('sandbox',repeat('a4',32),'revenuecat','still_pro_v3',h,'lifetime',4000,null,false,null,null),
  ('production',repeat('a5',32),'revenuecat','still_pro_v3',other_user,'lifetime',5000,null,true,null,null);
 result:=public.export_account_rights(h);
 if result->>'holder' is distinct from h::text or jsonb_array_length(result->'rights')<>4
   or not (result->'rights' @> '[{"term":"trial","expires_at":2592001000,"active":false},
    {"term":"lifetime","provider_product":"still_sync","expires_at":null,"active":true},
    {"term":"subscription","provider_product":"still_pro_yearly","expires_at":4102444800000},
    {"term":"lifetime","environment":"sandbox","active":false}]'::jsonb)
   or exists(select from jsonb_array_elements(result->'rights') r where r ?| array['holder','provider_key','right_id']) then
  raise exception 'incomplete or mis-scoped rights export';
 end if;
 update auth.users set banned_until=now()+interval '1 day' where id=h;
 begin
  perform public.export_account_rights(h);
  raise exception 'inactive export allowed';
 exception when sqlstate '42501' then null;
 end;
end;
$$;

commit;

-- Synthetic transactions only. Run after 0031 in the disposable rehearsal.
begin;
do $$
declare
 a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); token uuid; response jsonb; rid uuid;
 k text:=repeat('a7',32); life text:=repeat('a8',32); trial text:=repeat('a9',32);
 t bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint; obs jsonb;
begin
 insert into auth.users(id,email,email_confirmed_at) values(a,'apple-1@example.invalid',now()),(b,'apple-2@example.invalid',now());
 response:=public.start_apple_backup_trial(a,trial);
 if response->>'trial' is distinct from 'running' then raise exception 'backup missing'; end if;
 begin
  perform public.start_apple_backup_trial(b,trial);
  raise exception 'backup transaction replayed';
 exception when sqlstate 'PT409' then null; end;
 token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_monthly','101');
 obs:=jsonb_build_object('product','still_pro_monthly','transaction','101','purchasedAt',t-1000,'expiresAt',t+300000,
   'signedAt',t,'autoRenew',true,'billingRetry',false,'refunded',false,'renewal',false);
 response:=public.commit_apple_subscription_observation(k,token,true,a,gen_random_uuid(),0,null,obs);
 if response->>'status' is distinct from 'linked' then raise exception 'subscription not linked'; end if;
 if (select count(*) from private.access_lifecycle_events s join private.access_lifecycle_events c
     using(environment,event_key) where s.kind='trial_started' and c.kind='trial_converted'
     and c.channel='apple' and c.term='monthly' and c.environment='production')<>1
 then raise exception 'Apple backup trial conversion missing or duplicated'; end if;
 rid:=(response#>>'{right,right}')::uuid;
 if not exists(select from private.access_rights where right_id=rid and term='subscription' and active and expires_at=t+300000)
 then raise exception 'period missing'; end if;
 obs:=obs||jsonb_build_object('product','still_pro_yearly','transaction','102','purchasedAt',t-500,'signedAt',t+1,'expiresAt',t+700000,'renewal',true);
 for i in 1..2 loop
  token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_yearly','101');
  response:=public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
  if (response#>>'{right,right}')::uuid is distinct from rid then raise exception 'upgrade changed right'; end if;
 end loop;
 if (select count(*) from private.access_lifecycle_events where kind='renewal' and channel='apple' and term='yearly'
    and occurred_at=to_timestamp((t-500)/1000.0)) <> 1 then raise exception 'renewal duplicate or missing'; end if;
 -- Reactivating auto-renew on this period is not a second renewal.
 for i in 1..2 loop
  obs:=obs||jsonb_build_object('signedAt',t+1+i,'autoRenew',i=2);
  token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_yearly','101');
  perform public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
 end loop;
 if (select count(*) from private.access_lifecycle_events where kind='renewal' and channel='apple' and term='yearly')<>1
   or (select count(*) from private.access_lifecycle_events where kind='cancellation' and channel='apple' and term='yearly')<>1
 then raise exception 'auto-renew switch inflated Apple totals'; end if;
 token:=public.begin_apple_access_observation(life,'production','com.example.still','still_pro_v3','501');
 response:=public.commit_apple_access_observation(life,'production',token,true,a,gen_random_uuid(),0,null);
 if response->>'status' is distinct from 'linked' then raise exception 'lifetime missing'; end if;
 obs:=obs||jsonb_build_object('signedAt',t+4,'refunded',true);
 token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_monthly','101');
 response:=public.commit_apple_subscription_observation(k,token,false,null,null,null,null,obs);
 if response->>'status' is distinct from 'revoked' or exists(select from private.access_rights where right_id=rid and active)
  or not exists(select from private.access_rights where holder=a and active and term='lifetime') then raise exception 'refund isolation'; end if;
 obs:=obs||jsonb_build_object('signedAt',t+5,'refunded',false);
 token:=public.begin_apple_access_observation(k,'production','com.example.still','still_pro_yearly','101');
 response:=public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
 if response->>'status' is distinct from 'stale' then raise exception 'refunded period resurrected'; end if;
 obs:=obs||jsonb_build_object('signedAt',t+6,'purchasedAt',t,'transaction','103');
 response:=public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
 if response->>'status' is distinct from 'verified' then raise exception 'later renewal failed'; end if;
 token:=public.begin_apple_sandbox_review_observation(k,'com.example.still','still_pro_yearly','101');
 response:=public.commit_apple_sandbox_review_subscription(k,token,true,obs);
 if response->>'status' is distinct from 'verified' or (response#>>'{right,right}')::uuid=rid then raise exception 'review leaked'; end if;
 if exists(select from private.access_rights where environment='sandbox' and provider_key=k) then raise exception 'review wrote QA ledger'; end if;
 begin
  perform public.start_account_trial(a,'production');
  raise exception 'paid account got another trial';
 exception when sqlstate 'PT409' then null; end;
end;
$$;
rollback;

-- All identifiers and projects are synthetic. Roll back the fixture after the assertions.
begin;
do $$
declare
 h uuid:=gen_random_uuid(); s uuid:=gen_random_uuid(); op uuid:=gen_random_uuid();
 origin text:=repeat('a',64); project text:=repeat('b',64); first_cap text:=repeat('c',64); second_cap text:=repeat('d',64);
 sale jsonb; retry jsonb; tx jsonb; paid bigint; legacy uuid:=gen_random_uuid();
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'analytics-term@example.invalid',now());
 insert into private.analytics_subjects(subject_id,user_id,origin_key,epoch,created_at,last_activity_month)
  values(s,h,private.analytics_origin_key(decode(origin,'hex')),0,now(),current_date);
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,status,creation_started_at,paid_at,term)
  values(op,h,repeat('1',64),'cs_live_'||replace(op::text,'-',''),'paid_verified',now(),now(),'yearly');
 if private.analytics_claim_purchase(h,origin) is not null then raise exception 'purchase with no attribution'; end if;
 insert into private.purchase_analytics_attribution(operation_id,subject_id,surface,app_version)
  values(op,s,'chrome','3.2.0');
 if private.analytics_claim_purchase(h,project) is not null then raise exception 'another device claimed'; end if;
 sale:=private.analytics_claim_purchase(h,origin);
 if sale->>'term' is distinct from 'yearly' or sale->>'event' is distinct from 'purchase_recorded' then raise exception 'wrong web term'; end if;
 if private.analytics_claim_purchase(h,origin) is not null then raise exception 'duplicate lease'; end if;
 if not private.analytics_purchase_current(h,origin,op,(sale->>'token')::uuid) then raise exception 'claim not current'; end if;
 insert into private.review_trial_subjects values(h);
 if private.analytics_purchase_current(h,origin,op,(sale->>'token')::uuid) then raise exception 'review dispatched'; end if;
 perform private.analytics_finish_purchase(op,(sale->>'token')::uuid,false);
 if private.analytics_claim_purchase(h,origin) is not null then raise exception 'review claimed'; end if;
 begin
  perform private.apple_analytics_prepare(first_cap,origin,h,null,project,'app-ios','3.2.0');
  raise exception 'review prepared';
 exception when sqlstate '42501' then null; end;
 delete from private.review_trial_subjects where holder=h;
 retry:=private.analytics_claim_purchase(h,origin);
 if (retry-'token') is distinct from (sale-'token') then raise exception 'changed retry identity'; end if;
 perform private.analytics_finish_purchase(op,(retry->>'token')::uuid,true);
 if private.analytics_claim_purchase(h,origin) is not null then raise exception 'duplicate sale'; end if;
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,status,creation_started_at,paid_at)
  values(legacy,h,repeat('2',64),'cs_live_'||replace(legacy::text,'-',''),'paid_verified',now(),now());
 insert into private.purchase_analytics_attribution(operation_id,subject_id,surface,app_version)
  values(legacy,s,'firefox','3.1.2');
 sale:=private.analytics_claim_purchase(h,origin);
 if sale is null or sale ? 'term' or sale->>'event'<>'purchase_recorded' then raise exception 'legacy web shape changed'; end if;
 if not private.apple_analytics_prepare(first_cap,origin,h,null,project,'app-ios','3.2.0')
  or not private.apple_analytics_prepare(second_cap,origin,h,null,project,'app-ios','3.2.0') then raise exception 'prepare failed'; end if;
 update private.apple_purchase_analytics set prepared_at=now()-interval '1 second' where capability_hash in (first_cap,second_cap);
 paid:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 tx:=jsonb_build_object('key',repeat('f',64),'environment','production','bundleId','example.still',
   'productId','still_pro_yearly','transactionId','101','originalTransactionId','101','active',true,'purchasedAt',paid);
 if private.apple_analytics_commit(first_cap,origin,h,null,project,tx||'{"productId":"still_pro_trial_30d"}') is not null
  or private.apple_analytics_commit(first_cap,origin,h,null,project,tx||'{"environment":"sandbox"}') is not null
  or private.apple_analytics_commit(first_cap,origin,h,null,project,tx||'{"transactionId":"102"}') is not null
  or private.apple_analytics_commit(first_cap,origin,h,null,project,tx||'{"localOnly":true}') is not null
 then raise exception 'invalid Apple purchase claimed'; end if;
 sale:=private.apple_analytics_commit(first_cap,origin,h,null,project,tx);
 if sale#>>'{transaction,productId}' is distinct from 'still_pro_yearly' then raise exception 'no Apple sale'; end if;
 if private.apple_analytics_commit(second_cap,origin,h,null,project,tx) is not null then raise exception 'duplicate Apple receipt'; end if;
 if private.apple_analytics_commit(first_cap,origin,h,null,project,tx||'{"productId":"still_pro_monthly"}') is not null
 then raise exception 'Apple term changed'; end if;
 retry:=private.apple_analytics_commit(first_cap,origin,h,null,project,tx);
 if retry is distinct from sale then raise exception 'Apple event identity changed'; end if;
 if private.apple_analytics_commit(second_cap,origin,h,null,project,
      tx||jsonb_build_object('productId','still_pro_v3','key',repeat('e',64),'transactionId','456','originalTransactionId','456')) is null
 then raise exception 'legacy Apple lifetime refused'; end if;
 update private.analytics_subjects set retired_at=clock_timestamp(),retired_reason='device_erasure' where subject_id=s;
 if private.analytics_claim_purchase(h,origin) is not null then raise exception 'retired claim'; end if;
 begin
  perform private.apple_analytics_commit(first_cap,origin,h,null,project,tx);
  raise exception 'Apple erasure missed';
 exception when others then if sqlerrm<>'unavailable scope' then raise; end if; end;
end $$;
rollback;

-- A purchase, restore and repeated notifications represent one real sale. Refund after
-- account deletion must still be counted without recreating a customer or linking an event.
begin;
do $$
declare
 h uuid:=gen_random_uuid();
 op uuid:=gen_random_uuid();
 session_id text:='cs_live_LifetimeSynthetic';
 k text:=encode(sha256(uuid_send(op)),'hex');
begin
 insert into auth.users(id,email,email_confirmed_at) values(h,'ledger-case@example.invalid',now());
 insert into private.production_purchase_operations(operation_id,holder,configuration_hash,stripe_session_id,creation_started_at,status)
  values(op,h,repeat('b',64),session_id,now(),'session_bound');
 for i in 1..2 loop
  perform public.production_record_checkout_status(op,session_id,'paid_verified');
 end loop;
 perform public.production_record_checkout_status(op,session_id,'import_pending');
 perform public.production_record_checkout_status(op,session_id,'imported');
 perform public.production_record_checkout_status(op,session_id,'access_observed');
 delete from auth.users where id=h;
 for i in 1..2 loop
  perform public.production_record_checkout_status(op,session_id,'refunded');
 end loop;
 if (select array_agg(kind order by kind) from private.access_lifecycle_events where event_key=k
   and channel='web' and term='lifetime' and environment='production') is distinct from array['purchase','refund']
 then raise exception 'duplicate or missing web lifetime event'; end if;
end;
$$;
rollback;

-- For the disposable 0031 rehearsal. No scheduler, provider connection or pg_net needed.
begin;
do $$
declare token text:=encode(extensions.gen_random_bytes(32),'hex'); role_name text;
begin
 if exists(select from private.cancellation_retry_target) or exists(select from private.cancellation_retry_nonce)
  then raise exception 'retry should start inactive'; end if;
 foreach role_name in array array['anon','authenticated','service_role','still_qa_sandbox_writer','still_qa_sandbox_owner','still_entitlement_writer'] loop
  if has_function_privilege(role_name,'public.consume_cancellation_retry(text)','execute')<>(role_name='still_entitlement_writer')
     or has_function_privilege(role_name,'private.activate_cancellation_retry(text)','execute')
     or has_function_privilege(role_name,'private.dispatch_cancellation_retry()','execute')
     or has_any_column_privilege(role_name,'private.cancellation_retry_target','select,insert,update')
     or has_any_column_privilege(role_name,'private.cancellation_retry_nonce','select,insert,update')
  then raise exception 'retry authority escaped'; end if;
 end loop;
 insert into private.cancellation_retry_nonce values(true,sha256(convert_to(token,'UTF8')),clock_timestamp()+interval '2 minutes');
 if public.consume_cancellation_retry(null) or public.consume_cancellation_retry(token||'0')
  or public.consume_cancellation_retry(repeat('a',64))
  or not public.consume_cancellation_retry(token) or public.consume_cancellation_retry(token)
  then raise exception 'retry grant must be spent once'; end if;
 insert into private.cancellation_retry_nonce values(true,sha256(convert_to(token,'UTF8')),clock_timestamp()-interval '1 second');
 if public.consume_cancellation_retry(token) then raise exception 'expired retry grant'; end if;
end $$;
rollback;

-- A single multi-statement driver request shares an implicit transaction.
-- Commit membership independently so a rollback above cannot discard it.
begin;
-- Authorize the synthetic QA login for the separate writer check.
insert into auth.users(id,email,email_confirmed_at) values('cccccccc-cccc-cccc-cccc-cccccccccccc','qa-apple@example.invalid',now());
insert into private.qa_sandbox_subjects(holder,enabled) values('cccccccc-cccc-cccc-cccc-cccccccccccc',true);
commit;
