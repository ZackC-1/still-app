-- Read-only catalog gate for 0021 and its 0031 and 0034 extensions. Returns [] only for the exact reviewed bodies/roles/ACLs.
-- No account, transaction identity, credential or private provider payload is returned.
with installed as (
 select exists(select from supabase_migrations.schema_migrations where version='0031') as terms
), baseline(signature,owner,definer,body_md5,execute_role) as (values
 ('private.begin_access_observation_core(uuid,text)','postgres',false,'c38d125ea8557e5bfd2705123b7c5ee2','still_qa_sandbox_owner'),
 ('public.begin_access_observation(uuid,text)','postgres',true,'4918b74b2c10bd706b82dffee0335412','still_entitlement_writer'),
 ('private.commit_access_observation_core(uuid,text,uuid,jsonb)','postgres',false,'2f3c1aa3b2ccafd018d20378a92c8429','still_qa_sandbox_owner'),
 ('public.commit_access_observation(uuid,text,uuid,jsonb)','postgres',true,'e44ef2731c8d546faf000231906739f8','still_entitlement_writer'),
 ('private.confirm_access_observation_core(uuid,text,uuid)','postgres',false,'cc4e79e990537f22fd6e842b01b16d74','still_qa_sandbox_owner'),
 ('public.confirm_access_observation(uuid,text,uuid)','postgres',true,'a9b1a6af299c4046e3215e9710780175','still_entitlement_writer'),
 ('private.transfer_access_right_core(uuid,uuid,text,uuid,uuid,bigint)','postgres',false,'42292f7f9d1b38d035da9c237175c5ce','still_qa_sandbox_owner'),
 ('public.transfer_access_right(uuid,uuid,text,uuid,uuid,bigint)','postgres',true,'22dd4b425da7010dcdb75c454136164b','still_entitlement_writer'),
 ('private.begin_apple_access_observation_core(text,text,text,text,text)','postgres',false,'b351d4d43b77984fbace1d4d521221d6','still_qa_sandbox_owner'),
 ('public.begin_apple_access_observation(text,text,text,text,text)','postgres',true,'049d250a6c29c093fca93f54d5b5e42b','still_entitlement_writer'),
 ('private.commit_apple_access_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid)','postgres',false,'f0e27ae399210fcbd24b85299a46d5d2','still_qa_sandbox_owner'),
 ('public.commit_apple_access_observation(text,text,uuid,boolean,uuid,uuid,bigint,uuid)','postgres',true,'3d9903c5009d3a383ad2ccfaffc454ea','still_entitlement_writer'),
 ('private.confirm_apple_access_observation_core(text,text,uuid,uuid,uuid,bigint,bigint)','postgres',false,'98491c940d8357bcf9bbe239d806dd68','still_qa_sandbox_owner'),
 ('public.confirm_apple_access_observation(text,text,uuid,uuid,uuid,bigint,bigint)','postgres',true,'95ca51d90659174606564c17681d7a44','still_entitlement_writer'),
 ('private.read_linked_apple_transactions_core(uuid,text)','postgres',false,'2f7b11fb38ef267c42dba0a3ed9a25da','still_qa_sandbox_owner'),
 ('public.read_linked_apple_transactions(uuid,text)','postgres',true,'e7e252a83e0027c14c7a1b6cb2a29690','still_entitlement_writer'),
 ('private.read_access_removals_core(uuid,text,uuid,boolean)','postgres',false,'5d93b3aebe5f74d87d3a68b5cbf41003','still_qa_sandbox_owner'),
 ('public.read_access_removals(uuid,text,uuid)','postgres',true,'aebc3ad303e8663fea69e91809c5bf1d','still_entitlement_writer'),
 ('private.qa_sandbox_session()','postgres',false,'f9a9663df4c1ee634debec3269f135e8','still_qa_sandbox_owner'),
 ('private.qa_sandbox_confirmed_account(uuid,boolean,boolean)','postgres',true,'3e8f325dba0899f3e20c5ab88b6e8368','still_qa_sandbox_owner'),
 ('private.qa_sandbox_subject(uuid,boolean)','postgres',false,'de995fb4afdd5fd53755364323c36fa3','still_qa_sandbox_owner'),
 ('public.qa_sandbox_account_enabled(uuid)','still_qa_sandbox_owner',true,'ecb062a6f59a838c2d5e6cc0ace21281','still_qa_sandbox_writer'),
 ('public.qa_sandbox_begin_access_observation(uuid)','still_qa_sandbox_owner',true,'716b02117e9d0ebfa35912d6ef2ef00f','still_qa_sandbox_writer'),
 ('public.qa_sandbox_commit_access_observation(uuid,uuid,jsonb)','still_qa_sandbox_owner',true,'d6c2dc8e69606bc3f8802efe873c7ac6','still_qa_sandbox_writer'),
 ('public.qa_sandbox_confirm_access_observation(uuid,uuid)','still_qa_sandbox_owner',true,'df573ca762862755efd4cda3a03fe45a','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_access_removals(uuid,uuid)','still_qa_sandbox_owner',true,'b546ee50304e2a3ed74f45b198690320','still_qa_sandbox_writer'),
 ('public.qa_sandbox_transfer_access_right(uuid,uuid,uuid,uuid,bigint)','still_qa_sandbox_owner',true,'789a948ef5af2ef0d83946cd893ae403','still_qa_sandbox_writer'),
 ('public.qa_sandbox_begin_apple_access_observation(text,text,text,text)','still_qa_sandbox_owner',true,'324864634f6201d4140e4659f3bad93a','still_qa_sandbox_writer'),
 ('public.qa_sandbox_commit_apple_local(text,uuid,boolean)','still_qa_sandbox_owner',true,'70eb29aa3f006810b8e2b3a3685c4bd9','still_qa_sandbox_writer'),
 ('public.qa_sandbox_commit_apple_link(text,uuid,boolean,uuid,uuid,bigint,uuid)','still_qa_sandbox_owner',true,'bf7ca5f3c5a724862d45f1803cc3d8b2','still_qa_sandbox_writer'),
 ('public.qa_sandbox_confirm_apple_local(text,uuid,uuid,bigint,bigint)','still_qa_sandbox_owner',true,'fb61a7bc1f06facb09f76aee2360db04','still_qa_sandbox_writer'),
 ('public.qa_sandbox_confirm_apple_account(text,uuid,uuid,uuid,bigint,bigint)','still_qa_sandbox_owner',true,'bbf4be1efd59ba27ef41d8c8eca0c209','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_linked_apple_transactions(uuid)','still_qa_sandbox_owner',true,'8793c296d922a54842648b244df95326','still_qa_sandbox_writer'),
 ('public.qa_sandbox_prepare_checkout_operation(uuid,uuid,text)','still_qa_sandbox_owner',true,'487869bd4be9ab2711d251c58d6b6725','still_qa_sandbox_writer'),
 ('public.qa_sandbox_claim_checkout_creation(uuid,uuid,text)','still_qa_sandbox_owner',true,'6d387cc871c4dc41eee8d98543fe9cb1','still_qa_sandbox_writer'),
 ('public.qa_sandbox_bind_checkout_session(uuid,uuid,text,text)','still_qa_sandbox_owner',true,'ecdea1e4c5705c7afa219c40a66f847c','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_checkout_operation(uuid,uuid)','still_qa_sandbox_owner',true,'8586d443772ba39ceaf8317d4216237c','still_qa_sandbox_writer'),
 ('public.qa_sandbox_record_checkout_status(uuid,text,text)','still_qa_sandbox_owner',true,'f6d1374e0cd3b3efdf22178970836c39','still_qa_sandbox_writer'),
 ('private.cleanup_qa_sandbox_rate_counters()','postgres',true,'21402f33fc29688820c560050ac6ace4','postgres'),
 ('public.qa_sandbox_consume_rate_limit(text,integer,integer)','still_qa_sandbox_owner',true,'de6233e1d69b0aa0971fed9303c0cd76','still_qa_sandbox_writer')
), expected as (
 select b.signature,b.owner,b.definer,
  case when i.terms and b.signature='private.commit_access_observation_core(uuid,text,uuid,jsonb)' then 'a10127fde75d73961f5750b2c670c7e9'
       when i.terms and b.signature='private.read_linked_apple_transactions_core(uuid,text)' then '734cdef01992ffd62c1b8f7f741432ed'
       when i.terms and b.signature='public.qa_sandbox_prepare_checkout_operation(uuid,uuid,text)' then '232cf1a958605b020ae223bf71811109'
       when i.terms and b.signature='public.qa_sandbox_claim_checkout_creation(uuid,uuid,text)' then '4aefad94683f014fef875935495e8a81'
       when i.terms and b.signature='public.qa_sandbox_bind_checkout_session(uuid,uuid,text,text)' then '0ccf44d1822cf0b76159ba18520492b5'
       when i.terms and b.signature='public.qa_sandbox_read_checkout_operation(uuid,uuid)' then 'fc803345abc8490a3770ab7e457b8fad'
       when i.terms and b.signature='public.qa_sandbox_record_checkout_status(uuid,text,text)' then 'fc6e25760a49fd555e802d3749c7800c'
       when i.terms and b.signature='private.begin_apple_access_observation_core(text,text,text,text,text)' then '43b2451598bc860269b0bd0b0ea45ba2'
       when i.terms and b.signature='private.commit_apple_access_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid)' then 'cbf910855b0c1b2e0bfb2f090398ccf2'
       when i.terms and b.signature='private.confirm_apple_access_observation_core(text,text,uuid,uuid,uuid,bigint,bigint)' then '861fa37704c076bfac225889d64711a0'
       else b.body_md5 end as body_md5,b.execute_role
 from baseline b cross join installed i
 union all select extra.* from installed i cross join (values
 ('private.protect_access_right_term()','postgres',false,'0d82fcc718065367b168ee99582497fd','postgres'),
 ('private.account_has_right_history(uuid,text)','postgres',false,'2895c365778f11d8b55344a95cd402bc','still_qa_sandbox_owner'),
 ('private.read_account_rights_core(uuid,text)','postgres',false,'40d448a4b4ff75a7768a6de7130ea2c1','still_qa_sandbox_owner'),
 ('private.start_account_trial_core(uuid,text)','postgres',false,'1d38ca1352af428c8a688bb1d636458a','still_qa_sandbox_owner'),
 ('public.start_account_trial(uuid,text)','postgres',true,'38ce55cfed2db99a3e6e2d4681634958','still_entitlement_writer'),
 ('public.read_account_rights(uuid,text)','postgres',true,'e0d371a4bbb7f119951e5bb300302cf7','still_entitlement_writer'),
 ('public.qa_sandbox_start_account_trial(uuid)','still_qa_sandbox_owner',true,'1db9403594ecfc78caf2fcdb358b6dfe','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_account_rights(uuid)','still_qa_sandbox_owner',true,'dbb4a783489a7a1ed22d4f002b7ddcce','still_qa_sandbox_writer'),
 ('private.require_subscription_eligibility(uuid,text)','postgres',false,'18a82e55979b0f2c5390895c597e02b3','still_qa_sandbox_owner'),
 ('private.begin_web_subscription(text,text)','postgres',false,'2e0b83714caaea01fa8fd2f6ad90e73d','still_qa_sandbox_owner'),
 ('private.commit_web_subscription(text,uuid,uuid,text,text,text,text,bigint,bigint,boolean,boolean,boolean,boolean)','postgres',false,'862732c908299736ddec58d59da6385c','still_qa_sandbox_owner'),
 ('private.checkout_receipt(jsonb)','postgres',false,'cea1449f8c590f95826e4998b1c8b892','still_qa_sandbox_owner'),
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
 ('public.qa_sandbox_prepare_term_checkout(uuid,uuid,text,text)','still_qa_sandbox_owner',true,'1c7533d0ef3292cdb17246876e15c61d','still_qa_sandbox_writer'),
 ('public.qa_sandbox_start_apple_backup_trial(uuid,text)','still_qa_sandbox_owner',true,'ca44b240a4cdbce82c3a4d11035b75a5','still_qa_sandbox_writer'),
 ('private.valid_apple_period(jsonb,boolean,bigint)','postgres',false,'7fbbf7488e4df5c3f3c7d1bf913d6dd5','still_qa_sandbox_owner'),
 ('private.apply_apple_observation_core(text,text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)','postgres',false,'19599fc89eaef09604bfcb0bd9d4b09b','still_qa_sandbox_owner'),
 ('public.qa_sandbox_commit_apple_subscription(text,uuid,boolean,uuid,uuid,bigint,uuid,jsonb)','still_qa_sandbox_owner',true,'05ccd6ab3c8b1c54374742da9d875aae','still_qa_sandbox_writer')
 ) extra where i.terms
), routines as (
 select e.*,p.oid,p.proowner,p.prosecdef,p.proconfig,p.prosrc,p.proacl
 from expected e left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(e.signature)
), issues as (
 select 'missing_routine:'||signature as code from routines where oid is null
 union all select 'routine_owner:'||signature from routines where proowner is distinct from (select oid from pg_catalog.pg_roles where rolname=owner)
 union all select 'routine_definer:'||signature from routines where prosecdef is distinct from definer
 union all select 'routine_body:'||signature from routines where md5(prosrc) is distinct from body_md5
 union all select 'routine_path:'||signature from routines where proconfig is distinct from array['search_path=pg_catalog, pg_temp']::text[]
 union all select 'routine_acl:'||signature from routines r where
  (select array_agg(a.grantee order by a.grantee) from pg_catalog.aclexplode(coalesce(r.proacl,pg_catalog.acldefault('f',r.proowner))) a where a.privilege_type='EXECUTE')
  is distinct from (select array_agg(oid order by oid) from pg_catalog.pg_roles where rolname in (r.owner,r.execute_role))
 union all select 'routine_grant_option:'||signature from routines r,lateral pg_catalog.aclexplode(r.proacl) a where a.grantee<>r.proowner and a.is_grantable
 union all select 'unsafe_QA_role:'||rolname from pg_catalog.pg_roles where rolname in ('still_qa_sandbox_writer','still_qa_sandbox_owner')
  and (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolinherit or (rolname='still_qa_sandbox_owner' and rolcanlogin))
 union all select 'missing_QA_role' where (select count(*) from pg_catalog.pg_roles where rolname in ('still_qa_sandbox_writer','still_qa_sandbox_owner'))<>2
 union all select 'QA_role_membership' where exists(select 1 from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid=m.member
  where r.rolname in ('still_qa_sandbox_writer','still_qa_sandbox_owner')) or exists(select 1 from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid=m.roleid where r.rolname in ('still_qa_sandbox_writer','still_qa_sandbox_owner') and not (m.member=(select oid from pg_catalog.pg_roles where rolname='postgres') and m.admin_option and not m.inherit_option and not m.set_option and exists(select 1 from pg_catalog.pg_roles grantor where grantor.oid=m.grantor and grantor.rolsuper)))
 union all select 'QA_production_removal_default' where not exists(select 1 from pg_catalog.pg_proc p where p.oid=pg_catalog.to_regprocedure('private.read_access_removals_core(uuid,text,uuid,boolean)')
  and p.pronargdefaults=1 and pg_catalog.pg_get_expr(p.proargdefaults,0)='true')
 union all select 'QA_account_defaults' where not exists(select 1 from pg_catalog.pg_proc p where p.oid=pg_catalog.to_regprocedure('private.qa_sandbox_confirmed_account(uuid,boolean,boolean)')
  and p.pronargdefaults=2 and pg_catalog.pg_get_expr(p.proargdefaults,0)='false, true')
 union all select 'QA_missing_role_setting:'||setting from unnest(array['lock_timeout=1s','statement_timeout=2s','idle_in_transaction_session_timeout=5s','log_parameter_max_length=0','log_parameter_max_length_on_error=0']) setting
  where not exists(select 1 from pg_catalog.pg_db_role_setting s where s.setrole=(select oid from pg_catalog.pg_roles where rolname='still_qa_sandbox_writer') and s.setdatabase=0 and setting=any(s.setconfig))
 union all select 'QA_shared_RLS:'||t.name from unnest(array['access_observations','access_rights','access_revocations','access_transfer_operations','apple_access_observations','apple_access_link_operations']) t(name)
  where not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='private' and c.relname=t.name and c.relrowsecurity and not c.relforcerowsecurity)
 union all select 'QA_extra_policy:'||t.name from unnest(array['access_observations','access_rights','access_revocations','access_transfer_operations','apple_access_observations','apple_access_link_operations']) t(name)
  where (select count(*) from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid=p.polrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='private' and c.relname=t.name)<>1
 union all select 'QA_shared_trigger:'||c.relname from pg_catalog.pg_trigger tr join pg_catalog.pg_class c on c.oid=tr.tgrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where n.nspname='private' and c.relname in ('access_observations','access_rights','access_revocations','access_transfer_operations','apple_access_observations','apple_access_link_operations') and not tr.tgisinternal
   and not ((select terms from installed) and c.relname='access_rights' and
    ((tr.tgname='protect_access_right_term' and tr.tgfoid=to_regprocedure('private.protect_access_right_term()') and tr.tgtype=23)
     or (tr.tgname='record_paid_activation' and tr.tgfoid=to_regprocedure('private.record_paid_activation()') and tr.tgtype=21)) and tr.tgenabled='O'
    and tr.tgqual is null and tr.tgnargs=0 and tr.tgattr=''::int2vector)
 union all select 'QA_shared_trigger:access_rights' where (select terms from installed) and not exists(
  select from pg_catalog.pg_trigger where tgrelid=to_regclass('private.access_rights') and tgname='protect_access_right_term' and not tgisinternal)
 union all select 'QA_owner_default_execute' where exists(
  select 1 from pg_catalog.pg_roles r left join pg_catalog.pg_default_acl d on d.defaclrole=r.oid and d.defaclnamespace=0 and d.defaclobjtype='f',
   lateral pg_catalog.aclexplode(coalesce(d.defaclacl,pg_catalog.acldefault('f',r.oid))) a
  where r.rolname='still_qa_sandbox_owner' and a.privilege_type='EXECUTE' and a.grantee<>r.oid)
 union all select 'QA_retention_schedule' where not exists(select 1 from cron.job
  where jobname='still-qa-sandbox-rate-retention' and schedule='* * * * *' and active and username='postgres'
   and database=current_database() and command='set lock_timeout = ''1s''; set statement_timeout = ''5s''; select private.cleanup_qa_sandbox_rate_counters();')
 union all select 'QA_owner_schema_create' where (case when pg_catalog.to_regrole('still_qa_sandbox_owner') is null then false else pg_catalog.has_schema_privilege('still_qa_sandbox_owner','public','CREATE') end)
 union all select 'QA_live_RPC:'||signature from expected where signature like 'public.%' and signature not like 'public.qa_sandbox_%'
  and (case when pg_catalog.to_regrole('still_qa_sandbox_writer') is null or pg_catalog.to_regprocedure(signature) is null then false else pg_catalog.has_function_privilege('still_qa_sandbox_writer',pg_catalog.to_regprocedure(signature),'EXECUTE') end)
 union all select 'QA_internal_core:'||signature from expected where signature like 'private.%'
  and (case when pg_catalog.to_regrole('still_qa_sandbox_writer') is null or pg_catalog.to_regprocedure(signature) is null then false else pg_catalog.has_function_privilege('still_qa_sandbox_writer',pg_catalog.to_regprocedure(signature),'EXECUTE') end)
 union all select 'QA_direct_table:'||c.relname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  where ((n.nspname='private' and c.relname in ('qa_sandbox_subjects','qa_sandbox_purchase_operations','qa_sandbox_negative_rights','qa_sandbox_rate_windows','qa_sandbox_rate_counters',
   'access_rights','access_observations','access_revocations','access_transfer_operations','apple_access_observations','apple_access_link_operations')) or (n.nspname='public' and c.relname='entitlements'))
   and ((case when pg_catalog.to_regrole('still_qa_sandbox_writer') is null then false else pg_catalog.has_table_privilege('still_qa_sandbox_writer',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end)
    or (case when pg_catalog.to_regrole('still_qa_sandbox_writer') is null then false else pg_catalog.has_any_column_privilege('still_qa_sandbox_writer',c.oid,'SELECT,INSERT,UPDATE,REFERENCES') end))
 union all select 'QA_missing_table_or_RLS:'||name from unnest(array['qa_sandbox_subjects','qa_sandbox_purchase_operations','qa_sandbox_negative_rights','qa_sandbox_rate_windows','qa_sandbox_rate_counters']) name
  where not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='private' and c.relname=name and c.relrowsecurity)
 union all select 'QA_new_table_ACL:'||c.relname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace,
  lateral pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
  where n.nspname='private' and c.relname in ('qa_sandbox_subjects','qa_sandbox_purchase_operations','qa_sandbox_negative_rights','qa_sandbox_rate_windows','qa_sandbox_rate_counters')
   and a.grantee<>c.relowner and (a.grantee is distinct from (select oid from pg_catalog.pg_roles where rolname='still_qa_sandbox_owner') or a.is_grantable)
 union all select 'QA_new_column_ACL:'||c.relname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  join pg_catalog.pg_attribute col on col.attrelid=c.oid,lateral pg_catalog.aclexplode(col.attacl) a
  where n.nspname='private' and c.relname in ('qa_sandbox_subjects','qa_sandbox_purchase_operations','qa_sandbox_negative_rights','qa_sandbox_rate_windows','qa_sandbox_rate_counters')
   and a.grantee<>c.relowner and (a.grantee is distinct from (select oid from pg_catalog.pg_roles where rolname='still_qa_sandbox_owner') or a.is_grantable)
 union all select 'QA_owner_auth_mutation' where (case when pg_catalog.to_regrole('still_qa_sandbox_owner') is null then false else pg_catalog.has_table_privilege('still_qa_sandbox_owner','auth.users','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end)
  or (case when pg_catalog.to_regrole('still_qa_sandbox_owner') is null then false else pg_catalog.has_any_column_privilege('still_qa_sandbox_owner','auth.users','INSERT,UPDATE,REFERENCES') end)
 union all select 'QA_owner_legacy_mutation' where (case when pg_catalog.to_regrole('still_qa_sandbox_owner') is null then false else pg_catalog.has_table_privilege('still_qa_sandbox_owner','public.entitlements','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') end)
  or (case when pg_catalog.to_regrole('still_qa_sandbox_owner') is null then false else pg_catalog.has_any_column_privilege('still_qa_sandbox_owner','public.entitlements','INSERT,UPDATE,REFERENCES') end)
 union all select 'QA_wrong_RLS_policy:'||t.name from unnest(array['access_observations','access_rights','access_revocations','access_transfer_operations','apple_access_observations','apple_access_link_operations']) t(name)
  where not exists(select 1 from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid=p.polrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace
   where n.nspname='private' and c.relname=t.name and p.polname='qa_sandbox_owner' and p.polcmd='*' and p.polpermissive and p.polroles=array[(select oid from pg_catalog.pg_roles where rolname='still_qa_sandbox_owner')]
    and pg_catalog.pg_get_expr(p.polqual,p.polrelid)='(environment = ''sandbox''::text)' and pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)='(environment = ''sandbox''::text)')
 union all select 'QA_client_RPC:'||e.signature from expected e,pg_catalog.pg_roles r where e.signature like 'public.qa_sandbox_%'
  and r.rolname in ('anon','authenticated','service_role','still_entitlement_writer') and (case when pg_catalog.to_regprocedure(e.signature) is null then false else pg_catalog.has_function_privilege(r.oid,pg_catalog.to_regprocedure(e.signature),'EXECUTE') end)
)
select coalesce(json_agg(code order by code),'[]'::json) from (select distinct code from issues) sorted;
