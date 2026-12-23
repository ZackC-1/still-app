begin;
do $$
declare
 a uuid:='cccccccc-cccc-cccc-cccc-cccccccccccc'; token uuid; response jsonb;
 k text:=repeat('a7',32); trial text:=repeat('a9',32);
 t bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint; obs jsonb;
begin
 response:=public.qa_sandbox_start_apple_backup_trial(a,trial);
 if response->'counted' is distinct from 'false'::jsonb or response->>'trial' is distinct from 'running' then raise exception 'QA backup missing'; end if;
 token:=public.qa_sandbox_begin_apple_access_observation(k,'com.example.still','still_pro_monthly','101');
 obs:=jsonb_build_object('product','still_pro_monthly','transaction','101','purchasedAt',t-1000,'expiresAt',t+300000,
   'signedAt',t,'autoRenew',true,'billingRetry',false,'refunded',false,'renewal',false);
 response:=public.qa_sandbox_commit_apple_subscription(k,token,true,a,gen_random_uuid(),0,null,obs);
 if response->>'status' is distinct from 'linked' then raise exception 'QA subscription not linked'; end if;
 begin
  perform public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
  raise exception 'QA can reach production';
 exception when insufficient_privilege then null; end;
end;
$$;
rollback;
