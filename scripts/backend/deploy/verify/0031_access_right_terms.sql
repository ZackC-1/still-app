-- Read-only catalog check. Only fixed issue codes leave the database.
with expected(signature,owner,definer,body_md5,execute_role) as (values
 ('private.protect_access_right_term()','postgres',false,'0d82fcc718065367b168ee99582497fd','postgres'),
 ('private.account_has_right_history(uuid,text)','postgres',false,'2895c365778f11d8b55344a95cd402bc','still_qa_sandbox_owner'),
 ('private.read_account_rights_core(uuid,text)','postgres',false,'40d448a4b4ff75a7768a6de7130ea2c1','still_qa_sandbox_owner'),
 ('private.start_account_trial_core(uuid,text)','postgres',false,'1d38ca1352af428c8a688bb1d636458a','still_qa_sandbox_owner'),
 ('public.start_account_trial(uuid,text)','postgres',true,'38ce55cfed2db99a3e6e2d4681634958','still_entitlement_writer'),
 ('public.read_account_rights(uuid,text)','postgres',true,'e0d371a4bbb7f119951e5bb300302cf7','still_entitlement_writer'),
 ('public.qa_sandbox_start_account_trial(uuid)','still_qa_sandbox_owner',true,'1db9403594ecfc78caf2fcdb358b6dfe','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_account_rights(uuid)','still_qa_sandbox_owner',true,'dbb4a783489a7a1ed22d4f002b7ddcce','still_qa_sandbox_writer'),
 ('private.deactivate_deleted_account_rights()','postgres',true,'8f4988349366250d7eaefbd93a4be398','postgres'),
 ('private.commit_access_observation_core(uuid,text,uuid,jsonb)','postgres',false,'a10127fde75d73961f5750b2c670c7e9','still_qa_sandbox_owner'),
 ('public.reset_review_account_trial(uuid,text)','postgres',true,'5e4d9444298c78e585f2b8d339aaf35a','service_role'),
 ('private.require_subscription_eligibility(uuid,text)','postgres',false,'18a82e55979b0f2c5390895c597e02b3','still_qa_sandbox_owner'),
 ('private.begin_web_subscription(text,text)','postgres',false,'2e0b83714caaea01fa8fd2f6ad90e73d','still_qa_sandbox_owner'),
 ('private.commit_web_subscription(text,uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)','postgres',false,'862732c908299736ddec58d59da6385c','still_qa_sandbox_owner'),
 ('private.record_paid_activation()','postgres',false,'43466103d4bd6926a52e167e2795b55c','postgres'),
 ('private.checkout_receipt(jsonb)','postgres',false,'cea1449f8c590f95826e4998b1c8b892','still_qa_sandbox_owner'),
 ('public.production_detached_web_checkout(uuid,text)','postgres',true,'09d6bb53208c9231f8ec50aa0e51cbdb','still_entitlement_writer'),
 ('public.production_cancel_detached_web_checkout(uuid,text,text,text,text,text)','postgres',true,'d8a4f3a174a33fa76eae0853495cebd1','still_entitlement_writer'),
 ('public.production_begin_web_subscription(text)','postgres',true,'405bc01004d87799ed5e5f7c013eb64c','still_entitlement_writer'),
 ('public.production_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)','postgres',true,'5f9f2c792ab3328cdeda75d140fd5c8a','still_entitlement_writer'),
 ('public.production_read_web_subscription(uuid)','postgres',true,'80fa9cb4908194d25c909398030fcb72','still_entitlement_writer'),
 ('public.production_find_web_subscription(text)','postgres',true,'511bb490a85f1149799f98fac4f3369f','still_entitlement_writer'),
 ('public.production_pending_subscription_cancellations()','postgres',true,
  case when exists(select from supabase_migrations.schema_migrations where version='0034')
   then 'c04bdf46b939279c6c4ccdac14eab9e4' else '9aac70315cd917e7255e1e3124098c4b' end,'still_entitlement_writer'),
 ('public.production_confirm_subscription_cancellation(text,boolean)','postgres',true,'edff9b5c057fdd192f55309f1521a649','still_entitlement_writer'),
 ('public.qa_sandbox_detached_web_checkout(uuid,text)','still_qa_sandbox_owner',true,'de4e71dec5703833c53e0fcbb3fe06b9','still_qa_sandbox_writer'),
 ('public.qa_sandbox_cancel_detached_web_checkout(uuid,text,text,text,text,text)','still_qa_sandbox_owner',true,'6585488aad022eb4ff9a80d20aa06c0c','still_qa_sandbox_writer'),
 ('public.qa_sandbox_begin_web_subscription(text)','still_qa_sandbox_owner',true,'3ac3b78262400886ed430f0a7a44f0b0','still_qa_sandbox_writer'),
 ('public.qa_sandbox_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)','still_qa_sandbox_owner',true,'7068045cdb9b4eed80e83003fb9a0e1d','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_web_subscription(uuid)','still_qa_sandbox_owner',true,'8c2d2404a7f6a37739bd99648189a711','still_qa_sandbox_writer'),
 ('public.qa_sandbox_find_web_subscription(text)','still_qa_sandbox_owner',true,'113d7c4f18c1459b12e1777f987f5d06','still_qa_sandbox_writer'),
 ('public.qa_sandbox_pending_subscription_cancellations()','still_qa_sandbox_owner',true,
  case when exists(select from supabase_migrations.schema_migrations where version='0034')
   then 'd5add9d365cc56ef430b958382dc0fde' else 'da1dac9c1f5ce1c8e79a58c5cd7dc1f7' end,'still_qa_sandbox_writer'),
 ('public.qa_sandbox_confirm_subscription_cancellation(text,boolean)','still_qa_sandbox_owner',true,'fd72adbfcf6b2afeeb8b35439399c000','still_qa_sandbox_writer'),
 ('public.production_prepare_checkout_operation(uuid,uuid,text,text,text)','postgres',true,'6b3b7d3e286f65f56281d99cde0889a6','still_entitlement_writer'),
 ('public.production_prepare_checkout_operation_accepting(uuid,uuid,text,text[],text,text)','postgres',true,'75c7c5b064b432dc668adf5de063d791','still_entitlement_writer'),
 ('public.production_prepare_term_checkout(uuid,uuid,text,text[],text,text,text)','postgres',true,'327d69a6e90b798dc9e159bbf2e2288c','still_entitlement_writer'),
 ('public.qa_sandbox_prepare_checkout_operation(uuid,uuid,text)','still_qa_sandbox_owner',true,'232cf1a958605b020ae223bf71811109','still_qa_sandbox_writer'),
 ('public.qa_sandbox_prepare_term_checkout(uuid,uuid,text,text)','still_qa_sandbox_owner',true,'1c7533d0ef3292cdb17246876e15c61d','still_qa_sandbox_writer'),
 ('public.production_claim_checkout_creation(uuid,uuid,text,text,text)','postgres',true,'c6289739eb0a7cc4ed05d82a3ca5bae5','still_entitlement_writer'),
 ('public.qa_sandbox_claim_checkout_creation(uuid,uuid,text)','still_qa_sandbox_owner',true,'4aefad94683f014fef875935495e8a81','still_qa_sandbox_writer'),
 ('public.production_bind_checkout_session(uuid,uuid,text,text)','postgres',true,'b95711f731d9603ed5cd509ee0e847d8','still_entitlement_writer'),
 ('public.production_read_checkout_operation(uuid,uuid)','postgres',true,'56cded79928dd33d9c31f6cd170ba95a','still_entitlement_writer'),
 ('public.production_record_checkout_status(uuid,text,text)','postgres',true,'4947e276ecd2deb78c847f4b1ea65549','still_entitlement_writer'),
 ('public.qa_sandbox_bind_checkout_session(uuid,uuid,text,text)','still_qa_sandbox_owner',true,'0ccf44d1822cf0b76159ba18520492b5','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_checkout_operation(uuid,uuid)','still_qa_sandbox_owner',true,'fc803345abc8490a3770ab7e457b8fad','still_qa_sandbox_writer'),
 ('public.qa_sandbox_record_checkout_status(uuid,text,text)','still_qa_sandbox_owner',true,'fc6e25760a49fd555e802d3749c7800c','still_qa_sandbox_writer'),
 ('public.production_read_priced_checkout_operation(uuid,uuid)','postgres',true,'948b39795d1c615b11c5c1bb6b58017d','still_entitlement_writer'),
 ('public.production_close_unstarted_checkout(uuid,uuid,text)','postgres',true,'316a293b744853a7d83b9e89b859a129','still_entitlement_writer'),
 ('public.export_account_rights(uuid)','postgres',true,'ca338a5a56d9dd6f655759d400e39a7f','service_role'),
 ('public.start_apple_backup_trial(uuid,text)','postgres',true,'c2dde34af612f7afd3539fb5d042a81e','still_entitlement_writer'),
 ('public.qa_sandbox_start_apple_backup_trial(uuid,text)','still_qa_sandbox_owner',true,'ca44b240a4cdbce82c3a4d11035b75a5','still_qa_sandbox_writer'),
 ('private.valid_apple_period(jsonb,boolean,bigint)','postgres',false,'7fbbf7488e4df5c3f3c7d1bf913d6dd5','still_qa_sandbox_owner'),
 ('private.begin_apple_access_observation_core(text,text,text,text,text)','postgres',false,'43b2451598bc860269b0bd0b0ea45ba2','still_qa_sandbox_owner'),
 ('public.begin_apple_sandbox_review_observation(text,text,text,text)','postgres',true,'7e541a1278a2a84e7f93eeda2dc485c6','still_entitlement_writer'),
 ('private.apply_apple_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)','postgres',false,'19599fc89eaef09604bfcb0bd9d4b09b','still_qa_sandbox_owner'),
 ('private.commit_apple_access_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid)','postgres',false,'cbf910855b0c1b2e0bfb2f090398ccf2','still_qa_sandbox_owner'),
 ('private.confirm_apple_access_observation_core(text,text,uuid,uuid,uuid,bigint,bigint)','postgres',false,'861fa37704c076bfac225889d64711a0','still_qa_sandbox_owner'),
 ('private.read_linked_apple_transactions_core(uuid,text)','postgres',false,'734cdef01992ffd62c1b8f7f741432ed','still_qa_sandbox_owner'),
 ('public.commit_apple_subscription_observation(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)','postgres',true,'2b3b3bf6c139fd1f868e400a24499160','still_entitlement_writer'),
 ('public.qa_sandbox_commit_apple_subscription(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)','still_qa_sandbox_owner',true,'05ccd6ab3c8b1c54374742da9d875aae','still_qa_sandbox_writer'),
 ('public.commit_apple_sandbox_review_subscription(text,uuid,boolean,jsonb)','postgres',true,'ad22f29306507203f22e60261fb78e42','still_entitlement_writer'),
 ('public.commit_apple_sandbox_review_observation(text,uuid,boolean)','postgres',true,'078f2f887150d4c44a4c978e0f3133a7','still_entitlement_writer'),
 ('public.confirm_apple_sandbox_review_observation(text,uuid,uuid,bigint,bigint)','postgres',true,'b4f32fe1f159763b59c99aae7ea14591','still_entitlement_writer'),
 ('private.analytics_claim_purchase(uuid,text)','postgres',true,'42e0334268220e65d00f7c3f1f3bfa52','still_analytics_eraser'),
 ('private.analytics_purchase_current(uuid,text,uuid,uuid)','postgres',true,'15456180c16176ab2ed8b793c8b9cb8d','still_analytics_eraser'),
 ('private.apple_analytics_scope(text,uuid,integer)','postgres',true,'87592c925637e557ee18a21b02caf4d5','postgres'),
 ('private.apple_analytics_commit(text,text,uuid,integer,text,jsonb)','postgres',true,'0aa54a13201718ba5a3148d3624417e9','still_analytics_eraser'),
 ('private.record_lifetime_checkout()','postgres',false,'325aa64eab1d929ea059b91bb9c1796c','postgres'),
 ('public.consume_cancellation_retry(text)','postgres',true,'529009311f9f0b81e5ed57ecf3a1c9ba','still_entitlement_writer'),
 ('private.cancellation_retry_transport_ready()','postgres',false,'f99a27fd148f353976fd9cd5bf20f90a','postgres'),
 ('private.cancellation_retry_active(text)','postgres',false,'693b8c4291bbfc88013504b3a4b120c1','postgres'),
 ('private.activate_cancellation_retry(text)','postgres',false,'2d830e9723a3d9abb7e0cde481f9558b','postgres'),
 ('private.dispatch_cancellation_retry()','postgres',false,'d8e15509e94878ad87a9368a2fc1a627','postgres')
), routines as (
 select e.*,p.* from expected e left join pg_catalog.pg_proc p on p.oid=to_regprocedure(e.signature)
), tables(name,columns) as (values
 ('private.access_lifecycle_events',array['channel','environment','event_key','kind','occurred_at','term']),
 ('private.pending_subscription_cancellations',array['created_at','environment','immediate','subscription_id'])
), ledgers as (
 select t.*,c.* from tables t left join pg_catalog.pg_class c on c.oid=to_regclass(t.name)
), issues(code) as (
 select 'migration_version' where not exists(select from supabase_migrations.schema_migrations where version='0031')
 union all select 'routine_missing_or_changed' from routines where oid is null or md5(prosrc) is distinct from body_md5
   or proowner is distinct from (select oid from pg_roles where rolname=owner and not rolsuper)
   or prosecdef is distinct from definer or proconfig is distinct from array['search_path=pg_catalog, pg_temp']::text[]
   or prolang is distinct from (select oid from pg_language where lanname='plpgsql')
   or prokind<>'f' or proretset or pronargdefaults<>0
   or prorettype<>case
    when signature='private.protect_access_right_term()' then 'trigger'::regtype
    when signature='private.account_has_right_history(uuid,text)' then 'boolean'::regtype
    when signature='private.deactivate_deleted_account_rights()' then 'trigger'::regtype
    when signature='public.reset_review_account_trial(uuid,text)' then 'boolean'::regtype
    when signature='private.require_subscription_eligibility(uuid,text)' then 'void'::regtype
    when signature='private.begin_web_subscription(text,text)' then 'uuid'::regtype
    when signature='private.commit_web_subscription(text,uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)' then 'boolean'::regtype
    when signature='private.record_paid_activation()' then 'trigger'::regtype
    when signature='public.production_begin_web_subscription(text)' then 'uuid'::regtype
    when signature='public.production_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)' then 'boolean'::regtype
    when signature='public.production_cancel_detached_web_checkout(uuid,text,text,text,text,text)' then 'boolean'::regtype
    when signature='public.production_confirm_subscription_cancellation(text,boolean)' then 'boolean'::regtype
    when signature='public.qa_sandbox_begin_web_subscription(text)' then 'uuid'::regtype
    when signature='public.qa_sandbox_commit_web_subscription(uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)' then 'boolean'::regtype
    when signature='public.qa_sandbox_cancel_detached_web_checkout(uuid,text,text,text,text,text)' then 'boolean'::regtype
    when signature='public.qa_sandbox_confirm_subscription_cancellation(text,boolean)' then 'boolean'::regtype
 when signature in ('private.valid_apple_period(jsonb,boolean,bigint)', 'private.confirm_apple_access_observation_core(text,text,uuid,uuid,uuid,bigint,bigint)', 'public.confirm_apple_sandbox_review_observation(text,uuid,uuid,bigint,bigint)') then 'boolean'::regtype
 when signature in ('private.begin_apple_access_observation_core(text,text,text,text,text)', 'public.begin_apple_sandbox_review_observation(text,text,text,text)') then 'uuid'::regtype
    when signature='private.analytics_purchase_current(uuid,text,uuid,uuid)' then 'boolean'::regtype
    when signature='private.apple_analytics_scope(text,uuid,integer)' then 'uuid'::regtype
    when signature='private.record_lifetime_checkout()' then 'trigger'::regtype
    when signature in ('public.consume_cancellation_retry(text)','private.cancellation_retry_transport_ready()','private.cancellation_retry_active(text)','private.activate_cancellation_retry(text)','private.dispatch_cancellation_retry()') then 'boolean'::regtype
    else 'jsonb'::regtype end
 union all select 'unexpected_routine_grant' from routines r
   cross join lateral aclexplode(coalesce(r.proacl,acldefault('f',r.proowner))) a
   where a.grantee<>r.proowner and (a.grantee is distinct from (select oid from pg_roles where rolname=r.execute_role)
     or a.is_grantable or a.privilege_type<>'EXECUTE')
 union all select 'required_grant_missing' from routines r where not exists(
   select from aclexplode(coalesce(r.proacl,acldefault('f',r.proowner))) a join pg_roles p on p.oid=a.grantee
    where p.rolname=r.execute_role and a.privilege_type='EXECUTE')
 union all select 'ledger_missing_or_unprotected' from ledgers where oid is null or not relrowsecurity
  or relowner is distinct from (select oid from pg_roles where rolname='postgres') or relkind<>'r'
 union all select 'ledger_columns' from ledgers l where (select array_agg(attname::text order by attname) from pg_attribute
   where attrelid=l.oid and attnum>0 and not attisdropped) is distinct from l.columns
   or exists(select from pg_attribute where attrelid=l.oid and attnum>0 and not attisdropped and (not attnotnull or (attacl is not null and not (l.relname='pending_subscription_cancellations' and attname='immediate' and not exists(select from aclexplode(attacl) acl where acl.grantee<>(select oid from pg_roles where rolname='still_qa_sandbox_owner') or acl.is_grantable or acl.privilege_type<>'UPDATE')))))
 union all select 'unexpected_ledger_grant' from ledgers l cross join lateral aclexplode(coalesce(l.relacl,acldefault('r',l.relowner))) a
   where a.grantee<>l.relowner and ((l.relname='access_lifecycle_events' and a.privilege_type<>'INSERT')
    or (l.relname='pending_subscription_cancellations' and a.privilege_type not in ('SELECT','INSERT','DELETE')) or a.is_grantable
    or a.grantee is distinct from (select oid from pg_roles where rolname='still_qa_sandbox_owner'))
 union all select 'ledger_policy' from ledgers l where
   (select count(*) from pg_policy where polrelid=l.oid)<>1
   or exists(select from pg_trigger where tgrelid=l.oid and not tgisinternal)
 union all select 'qa_ledger_isolation' where not exists(select from pg_policy p
   where polrelid=to_regclass('private.access_lifecycle_events') and polcmd='a'
    and polroles=array[(select oid from pg_roles where rolname='still_qa_sandbox_owner')]
    and pg_get_expr(polwithcheck,polrelid)='(environment = ''sandbox''::text)'
    and has_table_privilege('still_qa_sandbox_owner',polrelid,'INSERT'))
 union all select 'web_isolation' from unnest(array['web_subscription_observations','web_subscriptions','pending_subscription_cancellations']) t(name)
  where not exists(select from pg_class c join pg_policy p on c.oid=p.polrelid where c.oid=to_regclass('private.'||t.name)
   and c.relrowsecurity and p.polcmd='*' and p.polroles=array[(select oid from pg_roles where rolname='still_qa_sandbox_owner')]
   and pg_get_expr(p.polqual,p.polrelid)='(environment = ''sandbox''::text)' and pg_get_expr(p.polwithcheck,p.polrelid)='(environment = ''sandbox''::text)'
   and (select count(*) from pg_policy where polrelid=c.oid)=1)
 union all select 'ledger_key' from ledgers l where not exists(select from pg_constraint c where c.conrelid=l.oid and c.contype='p'
   and pg_get_constraintdef(c.oid)=case l.relname when 'access_lifecycle_events' then 'PRIMARY KEY (environment, event_key, kind)'
   else 'PRIMARY KEY (environment, subscription_id)' end)
 union all select 'term_columns' where (select count(*) from pg_attribute a where attrelid=to_regclass('private.access_rights') and not attisdropped
   and ((attname='term' and atttypid='text'::regtype and attnotnull and exists(select from pg_attrdef d
    where d.adrelid=a.attrelid and d.adnum=a.attnum and pg_get_expr(d.adbin,d.adrelid)='''lifetime''::text'))
    or (attname='expires_at' and atttypid='bigint'::regtype and not attnotnull)
    or (attname in ('auto_renew','billing_retry') and atttypid='boolean'::regtype and not attnotnull)))<>4
 union all select 'term_constraints' where (select count(*) from pg_constraint where contype='c' and convalidated
   and ((conrelid=to_regclass('private.access_rights') and conname='access_rights_term_check'
         and md5(pg_get_constraintdef(oid))='6680658ed0c63881c8ee6f4b15bcf9be')
    or (conrelid=to_regclass('private.access_rights') and conname='access_rights_provider_source_check'
         and md5(pg_get_constraintdef(oid))='dd5592b566b61b29ead8ae8e5717e11f')
    or (conrelid=to_regclass('private.apple_access_observations') and conname='apple_access_observations_product_id_check'
         and md5(pg_get_constraintdef(oid))='7416cd50b5b488be12f88f29a1992191')))<>3
 union all select 'trial_uniqueness' where not exists(select from pg_index where indexrelid=to_regclass('private.access_rights_one_trial')
   and indrelid=to_regclass('private.access_rights') and indisunique and indisvalid and indisready
   and pg_get_expr(indpred,indrelid)='(term = ''trial''::text)' and pg_get_indexdef(indexrelid,1,true)='holder'
   and pg_get_indexdef(indexrelid,2,true)='environment' and indnkeyatts=2)
 union all select 'lifetime_checkout_trigger' from (values ('private.production_purchase_operations'),
  ('private.qa_sandbox_purchase_operations')) t(rel) where not exists(select from pg_trigger g
    join pg_attribute a on a.attrelid=g.tgrelid and a.attname='status' and not a.attisdropped
    where g.tgrelid=to_regclass(t.rel) and tgname='record_lifetime_checkout'
     and tgfoid=to_regprocedure('private.record_lifetime_checkout()') and tgtype=17 and tgenabled='O'
     and tgqual is null and tgnargs=0 and tgattr::text=a.attnum::text and not tgisinternal)
 union all select 'term_trigger' where not exists(select from pg_trigger where tgrelid=to_regclass('private.access_rights')
   and tgname='protect_access_right_term' and tgfoid=to_regprocedure('private.protect_access_right_term()')
   and tgtype=23 and tgenabled='O' and tgqual is null and tgnargs=0 and tgattr=''::int2vector and not tgisinternal)
 union all select 'paid_activation_trigger' where not exists(select from pg_trigger where tgrelid=to_regclass('private.access_rights')
   and tgname='record_paid_activation' and tgfoid=to_regprocedure('private.record_paid_activation()')
   and tgtype=21 and tgenabled='O' and tgqual is null and tgnargs=0 and tgattr=''::int2vector and not tgisinternal)
 union all select 'account_deletion_trigger' where not exists(select from pg_trigger where tgrelid=to_regclass('auth.users')
   and tgname='access_rights_account_deleted' and tgfoid=to_regprocedure('private.deactivate_deleted_account_rights()')
   and tgtype=11 and tgenabled='O' and tgqual is null and tgnargs=0 and not tgisinternal)
 union all select 'apple_trial_ledger' where not exists (
  select from pg_class c where c.oid=to_regclass('private.apple_trial_redemptions') and c.relrowsecurity and c.relkind='r'
   and relowner=(select oid from pg_roles where rolname='postgres')
   and (select array_agg(attname::text order by attname) from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped)
       =array['environment','provider_key']
   and not exists(select from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped
       and (not attnotnull or atttypid<>'text'::regtype or attacl is not null))
   and exists(select from pg_constraint x where x.conrelid=c.oid and x.contype='p'
      and pg_get_constraintdef(x.oid)='PRIMARY KEY (environment, provider_key)')
   and (select count(*) from pg_policy where polrelid=c.oid)=1
   and exists(select from pg_policy p where polrelid=c.oid and polcmd='a'
     and polroles=array[(select oid from pg_roles where rolname='still_qa_sandbox_owner')]
     and pg_get_expr(polwithcheck,polrelid)='(environment = ''sandbox''::text)')
   and has_table_privilege('still_qa_sandbox_owner',c.oid,'INSERT')
   and not exists(select from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner and
    (a.grantee is distinct from (select oid from pg_roles where rolname='still_qa_sandbox_owner') or a.privilege_type<>'INSERT' or a.is_grantable)))
 union all select 'apple_period_columns' from (values
  ('private.apple_access_observations','period_transaction','text',false),
  ('private.apple_access_observations','period_start','bigint',false),
  ('private.apple_access_observations','period_signed','bigint',false),
  ('private.apple_access_observations','period_refunded','boolean',true),
  ('private.apple_sandbox_review_access','period_transaction','text',false),
  ('private.apple_sandbox_review_access','period_start','bigint',false),
  ('private.apple_sandbox_review_access','period_signed','bigint',false),
  ('private.apple_sandbox_review_access','expires_at','bigint',false)
 ) e(rel,col,typ,required) where not exists(select from pg_attribute a where a.attrelid=to_regclass(e.rel)
   and a.attname=e.col and not a.attisdropped and a.atttypid=e.typ::regtype and a.attnotnull=e.required
   and (case when e.rel='private.apple_sandbox_review_access' then a.attacl is null
        else has_column_privilege('still_qa_sandbox_owner',a.attrelid,a.attnum,'UPDATE') and not exists(
          select from aclexplode(a.attacl) g where g.grantee is distinct from(select oid from pg_roles where rolname='still_qa_sandbox_owner')
             or g.privilege_type<>'UPDATE' or g.is_grantable) end))
 union all select 'apple_review_ledger' where not exists(select from pg_class c
  where c.oid=to_regclass('private.apple_sandbox_review_access') and c.relrowsecurity and c.relkind='r'
   and relowner=(select oid from pg_roles where rolname='postgres')
   and not exists(select from pg_policy where polrelid=c.oid)
   and not exists(select from pg_trigger where tgrelid=c.oid and not tgisinternal)
   and not exists(select from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner)
   and not exists(select from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped and attacl is not null)
   and exists(select from pg_constraint x where x.conrelid=c.oid and x.conname='apple_sandbox_review_access_product_id_check'
     and x.convalidated and pg_get_constraintdef(x.oid)='CHECK ((product_id = ANY (ARRAY[''still_pro_v3''::text, ''still_pro_monthly''::text, ''still_pro_yearly''::text])))'))
 union all select 'cancellation_retry_storage' from (values
  ('private.cancellation_retry_target',array['project_ref:text','singleton:boolean'],
   array['CHECK (((project_ref COLLATE "C") ~ ''^[a-z]{20}$''::text))','CHECK (singleton)','PRIMARY KEY (singleton)']),
  ('private.cancellation_retry_nonce',array['expires_at:timestamp with time zone','singleton:boolean','token_hash:bytea'],
   array['CHECK ((octet_length(token_hash) = 32))','CHECK (isfinite(expires_at))','CHECK (singleton)','PRIMARY KEY (singleton)'])
 ) e(rel,columns,checks) where not exists(select from pg_class c
  where c.oid=to_regclass(e.rel) and c.relkind='r' and c.relrowsecurity and not c.relforcerowsecurity
   and c.relowner=(select oid from pg_roles where rolname='postgres' and not rolsuper)
   and not exists(select from pg_policy where polrelid=c.oid)
   and not exists(select from pg_trigger where tgrelid=c.oid and not tgisinternal)
   and not exists(select from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner)
   and (select array_agg(attname::text||':'||atttypid::regtype::text order by attname)
      from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped and attnotnull
        and attacl is null and not atthasdef)=e.columns
   and (select count(*) from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped)=cardinality(e.columns)
   and (select count(*) from pg_constraint where conrelid=c.oid and contype in ('c','p'))=cardinality(e.checks)
   and (select array_agg(pg_get_constraintdef(oid)) from pg_constraint where conrelid=c.oid and convalidated
        and contype in ('c','p')) @> e.checks)
)
select coalesce(json_agg(distinct code order by code),'[]'::json) as issues from issues;
