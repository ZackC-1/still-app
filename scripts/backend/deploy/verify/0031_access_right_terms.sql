-- Read-only catalog check. Only fixed issue codes leave the database.
with expected(signature,owner,definer,body_md5,execute_role) as (values
 ('private.protect_access_right_term()','postgres',false,'0d82fcc718065367b168ee99582497fd','postgres'),
 ('private.account_has_right_history(uuid,text)','postgres',false,'2895c365778f11d8b55344a95cd402bc','still_qa_sandbox_owner'),
 ('private.read_account_rights_core(uuid,text)','postgres',false,'40d448a4b4ff75a7768a6de7130ea2c1','still_qa_sandbox_owner'),
 ('private.start_account_trial_core(uuid,text)','postgres',false,'aa1eadbb10a0a474f630b7caebe25b67','still_qa_sandbox_owner'),
 ('public.start_account_trial(uuid,text)','postgres',true,'38ce55cfed2db99a3e6e2d4681634958','still_entitlement_writer'),
 ('public.read_account_rights(uuid,text)','postgres',true,'e0d371a4bbb7f119951e5bb300302cf7','still_entitlement_writer'),
 ('public.qa_sandbox_start_account_trial(uuid)','still_qa_sandbox_owner',true,'1db9403594ecfc78caf2fcdb358b6dfe','still_qa_sandbox_writer'),
 ('public.qa_sandbox_read_account_rights(uuid)','still_qa_sandbox_owner',true,'dbb4a783489a7a1ed22d4f002b7ddcce','still_qa_sandbox_writer'),
 ('private.deactivate_deleted_account_rights()','postgres',true,'7d40565e4408acb43d141909f2dad6a1','postgres'),
 ('private.commit_access_observation_core(uuid,text,uuid,jsonb)','postgres',false,'a10127fde75d73961f5750b2c670c7e9','still_qa_sandbox_owner'),
 ('private.read_linked_apple_transactions_core(uuid,text)','postgres',false,'0206dc58cb62820b10956d16c5cbe52d','still_qa_sandbox_owner')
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
   or prorettype<>case when signature like '%()' then 'trigger'::regtype
    when signature like 'private.account_has_right_history(%' then 'boolean'::regtype else 'jsonb'::regtype end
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
   or exists(select from pg_attribute where attrelid=l.oid and attnum>0 and not attisdropped and (not attnotnull or attacl is not null))
 union all select 'unexpected_ledger_grant' from ledgers l cross join lateral aclexplode(coalesce(l.relacl,acldefault('r',l.relowner))) a
   where a.grantee<>l.relowner and (l.relname<>'access_lifecycle_events' or a.privilege_type<>'INSERT' or a.is_grantable
    or a.grantee is distinct from (select oid from pg_roles where rolname='still_qa_sandbox_owner'))
 union all select 'ledger_policy' from ledgers l where
   (select count(*) from pg_policy where polrelid=l.oid)<>case when relname='access_lifecycle_events' then 1 else 0 end
   or exists(select from pg_trigger where tgrelid=l.oid and not tgisinternal)
 union all select 'qa_ledger_isolation' where not exists(select from pg_policy p
   where polrelid=to_regclass('private.access_lifecycle_events') and polcmd='a'
    and polroles=array[(select oid from pg_roles where rolname='still_qa_sandbox_owner')]
    and pg_get_expr(polwithcheck,polrelid)='(environment = ''sandbox''::text)'
    and has_table_privilege('still_qa_sandbox_owner',polrelid,'INSERT'))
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
 union all select 'term_trigger' where not exists(select from pg_trigger where tgrelid=to_regclass('private.access_rights')
   and tgname='protect_access_right_term' and tgfoid=to_regprocedure('private.protect_access_right_term()')
   and tgtype=23 and tgenabled='O' and tgqual is null and tgnargs=0 and tgattr=''::int2vector and not tgisinternal)
 union all select 'account_deletion_trigger' where not exists(select from pg_trigger where tgrelid=to_regclass('auth.users')
   and tgname='access_rights_account_deleted' and tgfoid=to_regprocedure('private.deactivate_deleted_account_rights()')
   and tgtype=11 and tgenabled='O' and tgqual is null and tgnargs=0 and not tgisinternal)
)
select coalesce(json_agg(distinct code order by code),'[]'::json) as issues from issues;
