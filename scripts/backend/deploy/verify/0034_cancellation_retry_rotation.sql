-- Catalog only. Never read or advance the counters during verification.
with expected(signature,owner_name,definer,body_md5,execute_role) as (values
 ('private.cancellation_retry_batch(text,bigint)','postgres',false,'50bdf142b0dbb81072b833202fcf2e46','still_qa_sandbox_owner'),
 ('public.production_pending_subscription_cancellations()','postgres',true,'c04bdf46b939279c6c4ccdac14eab9e4','still_entitlement_writer'),
 ('public.qa_sandbox_pending_subscription_cancellations()','still_qa_sandbox_owner',true,'d5add9d365cc56ef430b958382dc0fde','still_qa_sandbox_writer')
), routines as (
 select e.*,p.* from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
), counters as (
 select e.*,c.relowner,c.relacl,s.* from (values
  ('private.production_cancellation_turn',false),('private.qa_sandbox_cancellation_turn',true)
 ) e(name,qa) left join pg_class c on c.oid=to_regclass(e.name) left join pg_sequence s on s.seqrelid=c.oid
), issues(code) as (
 select 'migration_version' where not exists(select from supabase_migrations.schema_migrations where version='0034')
 union all select 'rotation_counter' from counters where seqrelid is null
  or relowner is distinct from (select oid from pg_roles where rolname='postgres' and not rolsuper)
  or seqtypid<>'bigint'::regtype or seqincrement<>1 or seqstart<>1 or seqcache<>1 or seqmin<>1
  or seqmax<>9223372036854775807 or seqcycle
 union all select 'rotation_privilege' from counters where
  exists(select from aclexplode(relacl) x where x.grantee<>relowner and
    (not qa or x.grantee is distinct from to_regrole('still_qa_sandbox_owner') or x.privilege_type<>'USAGE' or x.is_grantable))
  or (qa and has_sequence_privilege(to_regrole('still_qa_sandbox_owner'),seqrelid,'USAGE') is not true)
 union all select 'rotation_reader_access' where
  has_schema_privilege(to_regrole('still_qa_sandbox_owner'),to_regnamespace('private'),'USAGE') is not true
  or has_table_privilege(to_regrole('still_qa_sandbox_owner'),to_regclass('private.pending_subscription_cancellations'),'SELECT') is not true
 union all select 'rotation_routine' from routines where oid is null or proowner is distinct from to_regrole(owner_name)
  or md5(prosrc) is distinct from body_md5 or prosecdef is distinct from definer or prorettype<>'jsonb'::regtype
  or proconfig is distinct from array['search_path=pg_catalog, pg_temp']::text[]
  or provolatile::text<>case when definer then 'v' else 's' end or proretset or prokind<>'f'
  or prolang<>(select oid from pg_language where lanname=case when definer then 'plpgsql' else 'sql' end)
 union all select 'rotation_routine_privilege' from routines where
  exists(select from aclexplode(coalesce(proacl,acldefault('f',proowner))) x where x.grantee<>proowner and
    (x.grantee is distinct from to_regrole(execute_role) or x.is_grantable))
  or not exists(select from aclexplode(proacl) x where x.grantee=to_regrole(execute_role) and x.privilege_type='EXECUTE')
)
select coalesce(jsonb_agg(distinct code order by code),'[]'::jsonb) as issues from issues;
