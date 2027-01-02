-- One safe catalog query on either side of 0033. Protected provisioning may
-- subsequently enable LOGIN, which conveys no additional object privileges.
with authority as (
 select (select oid from pg_roles where rolname='postgres' and not rolsuper) as owner_id,
  (select oid from pg_roles where rolname='still_cancellation_relay' and rolconnlimit=2
    and not (rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
    and rolconfig @> array['statement_timeout=10s','lock_timeout=1s','idle_in_transaction_session_timeout=10s']) as relay,
  to_regnamespace('still_retry') as api,
  to_regclass('private.cancellation_retry_relay') as storage
), expected(signature,definer,returns,body_md5) as (values
 ('private.cancellation_retry_relay_isolated()',false,'boolean','9acd0ebe631d9e6b420f1b82e7e29805'),
 ('private.cancellation_retry_relay_status(text)',false,'text','53fc78ab08a253caaf0e0faa3609395a'),
 ('private.cancellation_retry_relay_active(text)',false,'boolean','b78c2a98bc116e209fa4ee7dfcce39a8'),
 ('private.activate_cancellation_retry_relay(text)',false,'boolean','1aaaeb771d4c2823ceaeb4f4c0545c2a'),
 ('private.authorize_cancellation_retry()',false,'boolean','4622faf218d68069402d2fcd7f506887'),
 ('still_retry.redeem()',true,'text','6557964973b4918adf7af7bfad3de175')
), routines as (
 select e.*,p.* from expected e left join pg_proc p on p.oid=to_regprocedure(e.signature)
), issues(code) as (
 select 'migration_version' where not exists(select from supabase_migrations.schema_migrations where version='0033')
 union all select 'relay_role' from authority a where a.owner_id is null or a.relay is null
  or has_database_privilege(a.relay,current_database(),'CREATE')
  or exists(select from pg_auth_members where member=a.relay or (roleid=a.relay and member<>a.owner_id))
 union all select 'relay_schema' from authority a where not exists(select from pg_namespace n
  where n.oid=a.api and n.nspowner=a.owner_id and has_schema_privilege(a.relay,n.oid,'USAGE')
   and not exists(select from aclexplode(n.nspacl) x where x.grantee<>a.owner_id
    and (x.grantee<>a.relay or x.privilege_type<>'USAGE' or x.is_grantable)))
  or exists(select from pg_class c where c.relnamespace=a.api)
  or exists(select from pg_proc p where p.pronamespace=a.api and p.oid is distinct from to_regprocedure('still_retry.redeem()'))
 union all select 'relay_storage' from authority a where not exists(select from pg_class c where c.oid=a.storage
  and c.relkind='r' and c.relowner=a.owner_id and c.relrowsecurity and not c.relforcerowsecurity
  and not exists(select from pg_policy where polrelid=c.oid)
  and not exists(select from pg_trigger where tgrelid=c.oid and not tgisinternal)
  and not exists(select from aclexplode(c.relacl) x where x.grantee<>a.owner_id)
  and not exists(select from pg_attribute where attrelid=c.oid and attacl is not null)
  and (select array_agg(attname::text||':'||atttypid::regtype::text||':'||attnotnull::text order by attname)
   from pg_attribute where attrelid=c.oid and attnum>0 and not attisdropped)=array[
    'authorized_until:timestamp with time zone:false','database_id:oid:true','database_owner:oid:true',
    'job_id:bigint:true','last_slot:timestamp with time zone:false','project_ref:text:true','singleton:boolean:true']
  and (select md5(string_agg(pg_get_constraintdef(oid),',' order by pg_get_constraintdef(oid)))
    from pg_constraint where conrelid=c.oid and convalidated and contype in ('p','c'))='dcfb6fd2838f244115b5a7c064cdf669')
 union all select 'relay_routine' from routines r cross join authority a where r.oid is null
  or r.proowner is distinct from a.owner_id or md5(r.prosrc) is distinct from r.body_md5
  or r.prosecdef is distinct from r.definer or r.prorettype<>r.returns::regtype
  or r.proconfig is distinct from array['search_path=pg_catalog, pg_temp']::text[]
  or r.provolatile<>'v' or r.proretset or r.prokind<>'f'
 union all select 'relay_routine_grant' from routines r cross join authority a where
  exists(select from aclexplode(coalesce(r.proacl,acldefault('f',r.proowner))) x where x.grantee<>r.proowner
    and (r.signature<>'still_retry.redeem()' or x.grantee is distinct from a.relay or x.is_grantable))
  or (r.signature='still_retry.redeem()' and not has_function_privilege(a.relay,r.oid,'EXECUTE'))
 union all select 'relay_extra_access' from authority a where
  exists(select from pg_namespace n where n.nspname in
    ('auth','private','public','storage','supabase_migrations','still_lifecycle','still_retry','cron','extensions')
    and (has_schema_privilege(a.relay,n.oid,'CREATE') or (n.nspname='cron' and has_schema_privilege(a.relay,n.oid,'USAGE'))))
  or exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname in ('auth','private','public','storage','supabase_migrations','still_lifecycle','still_retry')
    and ((c.relkind in ('r','v','m','p','f') and
     (has_table_privilege(a.relay,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      or has_any_column_privilege(a.relay,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
     or (c.relkind='S' and has_sequence_privilege(a.relay,c.oid,'USAGE,SELECT,UPDATE'))))
  or exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname in ('private','public','still_lifecycle','cron')
    and has_schema_privilege(a.relay,n.oid,'USAGE') and has_function_privilege(a.relay,p.oid,'EXECUTE')
    -- The hosted RLS hook inherits PUBLIC EXECUTE, but PostgreSQL cannot invoke a
    -- PL/pgSQL event_trigger as a SQL function. Pin its body and active binding.
    and not (n.nspname='public' and p.proname='rls_auto_enable' and p.pronargs=0
     and p.prokind='f' and p.prorettype='pg_catalog.event_trigger'::regtype and not p.proretset
     and p.proowner=a.owner_id and p.prosecdef and md5(p.prosrc)='99be20677b456ea8d3be47bdd44fb369'
     and exists(select from pg_language l where l.oid=p.prolang and l.lanname='plpgsql')
     and exists(select from pg_event_trigger e where e.evtfoid=p.oid and e.evtname='ensure_rls'
      and e.evtevent='ddl_command_end' and e.evtenabled='O')
     and not exists(select from aclexplode(p.proacl) x where x.grantee=a.relay))
    and not exists(select from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid
      and d.deptype='e' and n.nspname='public'))
)
select coalesce(json_agg(distinct code order by code),'[]'::json) as issues from issues;
