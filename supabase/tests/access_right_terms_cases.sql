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
 if result->>'trial' is distinct from 'running' or trial is null or started is null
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
 if jsonb_array_length(result->'rights')<>3 or result#>>'{rights,1,provider_product}' is distinct from 'still_pro_yearly'
   or result#>>'{rights,1,auto_renew}' is distinct from 'true' or result#>>'{rights,1,billing_retry}' is distinct from 'false' then
  raise exception 'subscription terms missing';
 end if;
 if (select count(*) from private.access_lifecycle_events where kind='trial_started')<>1 then raise exception 'missing trial start'; end if;
 insert into private.access_lifecycle_events select * from private.access_lifecycle_events on conflict do nothing;
 if (select count(*) from private.access_lifecycle_events)<>1 then raise exception 'duplicate lifecycle event'; end if;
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
