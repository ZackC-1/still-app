begin;
do $$
declare
 a uuid:='cccccccc-cccc-cccc-cccc-cccccccccccc'; token uuid; response jsonb;
 op uuid:=gen_random_uuid(); cfg text:=repeat('a',64); sid text:='sub_LateSandbox'; cs text:='cs_test_LateSandbox';
 k text:=repeat('a7',32); trial text:=repeat('a9',32);
 t bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint; obs jsonb;
begin
 response:=public.qa_sandbox_start_apple_backup_trial(a,trial);
 if response->'counted' is distinct from 'false'::jsonb or response->>'trial' is distinct from 'running' then raise exception 'QA backup missing'; end if;
 perform public.qa_sandbox_prepare_term_checkout(op,a,cfg,'yearly');
 perform public.qa_sandbox_claim_checkout_creation(op,a,cfg);
 perform public.qa_sandbox_bind_checkout_session(op,a,cs,cfg);
 if public.qa_sandbox_detached_web_checkout(op,cs) is not null
    or public.qa_sandbox_cancel_detached_web_checkout(op,cs,sid,'cus_Sandbox','yearly',cfg) then
  raise exception 'QA detached cancellation affected a live account';
 end if;
 token:=public.qa_sandbox_begin_apple_access_observation(k,'com.example.still','still_pro_monthly','101');
 obs:=jsonb_build_object('product','still_pro_monthly','transaction','101','purchasedAt',t-1000,'expiresAt',t+300000,
   'signedAt',t,'autoRenew',true,'billingRetry',false,'refunded',false,'renewal',false);
 response:=public.qa_sandbox_commit_apple_subscription(k,token,true,a,gen_random_uuid(),0,null,obs);
 if response->>'status' is distinct from 'linked' then raise exception 'QA subscription not linked'; end if;
 begin
  perform public.qa_sandbox_claim_checkout_creation(op,a,cfg);
  raise exception 'browser could reopen a subscription after linking Apple';
 exception when sqlstate 'PT409' then null; end;
 token:=public.qa_sandbox_begin_web_subscription(sid);
 if not public.qa_sandbox_commit_web_subscription(token,op,cs,sid,'cus_Sandbox','yearly',t-1000,t+300000,true,false,true,false)
    or not public.qa_sandbox_confirm_subscription_cancellation(sid,true) then
  raise exception 'late payment after Apple link failed to queue a cancellation';
 end if;
 response:=public.qa_sandbox_read_account_rights(a);
 if jsonb_array_length(response->'rights') is distinct from 1 or not (response->'rights' @> '[{"provider_source":"apple"}]') then
  raise exception 'competing Apple and web subscriptions both granted access';
 end if;
 begin
  perform public.production_detached_web_checkout(op,cs);
  raise exception 'sandbox read detached production purchase';
 exception when insufficient_privilege then null; end;
 begin
  perform public.commit_apple_subscription_observation(k,token,true,null,null,null,null,obs);
  raise exception 'QA can reach production';
 exception when insufficient_privilege then null; end;
end;
$$;
rollback;

-- A Stripe refund after an Apple lifetime upgrade must revoke only the web subscription.
begin;
do $$
declare
 a uuid:='cccccccc-cccc-cccc-cccc-cccccccccccc'; token uuid; response jsonb;
 op uuid:=gen_random_uuid(); cfg text:=repeat('b',64); sid text:='sub_Upgrade'; cs text:='cs_test_Upgrade';
 k text:=repeat('b7',32); lifetime text;
 t bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
begin
 perform public.qa_sandbox_prepare_term_checkout(op,a,cfg,'yearly');
 perform public.qa_sandbox_claim_checkout_creation(op,a,cfg);
 perform public.qa_sandbox_bind_checkout_session(op,a,cs,cfg);
 perform public.qa_sandbox_record_checkout_status(op,cs,'paid_verified');
 token:=public.qa_sandbox_begin_web_subscription(sid);
 if public.qa_sandbox_commit_web_subscription(token,op,cs,sid,'cus_Upgrade','yearly',t-1000,t+300000,true,false,true,false) is not true then
  raise exception 'web purchase failed';
 end if;
 token:=public.qa_sandbox_begin_apple_access_observation(k,'com.example.still','still_pro_v3','501');
 response:=public.qa_sandbox_commit_apple_link(k,token,true,a,gen_random_uuid(),0,null);
 lifetime:=response#>>'{right,right}';
 if lifetime is null or public.qa_sandbox_confirm_subscription_cancellation(sid,false) is not true then
  raise exception 'lifetime upgrade failed to queue an end-of-period stop';
 end if;
 for i in 1..2 loop
  token:=public.qa_sandbox_begin_web_subscription(sid);
  if public.qa_sandbox_commit_web_subscription(token,op,cs,sid,'cus_Upgrade','yearly',t-1000,t+300000,false,false,false,true) is not true then
   raise exception 'web refund or replay failed';
  end if;
 end loop;
 token:=public.qa_sandbox_begin_web_subscription(sid);
 if public.qa_sandbox_commit_web_subscription(token,op,cs,sid,'cus_Upgrade','yearly',t-1000,t+300000,true,false,true,false) is not false then
  raise exception 'stale paid observation resurrected a refunded web period';
 end if;
 response:=public.qa_sandbox_read_account_rights(a);
 if jsonb_array_length(response->'rights') is distinct from 1 or response#>>'{rights,0,right}' is distinct from lifetime
    or response#>>'{rights,0,term}' is distinct from 'lifetime' then
  raise exception 'web refund did not preserve the original lifetime right';
 end if;
end;
$$;
rollback;
