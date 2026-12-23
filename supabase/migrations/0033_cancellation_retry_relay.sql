-- A protected operator separately enables the dedicated login, binds this database
-- and installs the schedule. The relay runs one fixed SELECT over verified TLS.
-- No credential is enqueued, and the 0031 transport is unchanged.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog,pg_temp;
do $$
begin
 if current_user<>'postgres' or session_user<>'postgres' or current_database()<>'postgres'
  or not exists(select from pg_roles where rolname=current_user and not rolsuper and rolcreaterole)
  or current_setting('server_version_num')::int<170000
  or to_regprocedure('public.consume_cancellation_retry(text)') is null
  or to_regclass('private.pending_subscription_cancellations') is null
  or to_regclass('still_lifecycle.cancellation_watch') is null
  or exists(select from pg_roles where rolname='still_cancellation_relay') then
  raise exception 'unverified retry relay installation' using errcode='42501';
 end if;
end $$;

create role still_cancellation_relay nologin noinherit nosuperuser nocreatedb nocreaterole
 noreplication nobypassrls connection limit 2;
alter role still_cancellation_relay set statement_timeout='10s';
alter role still_cancellation_relay set lock_timeout='1s';
alter role still_cancellation_relay set idle_in_transaction_session_timeout='10s';
create schema still_retry authorization postgres;
revoke all on schema still_retry from public,anon,authenticated,service_role;
grant usage on schema still_retry to still_cancellation_relay;

-- A spent slot retains its start, even after the endpoint consumes the nonce.
create table private.cancellation_retry_relay (
 singleton boolean primary key check(singleton),
 project_ref text not null check(project_ref collate "C" ~ '^[a-z]{20}$'),
 database_id oid not null,
 database_owner oid not null,
 job_id bigint not null check(job_id>0),
 last_slot timestamptz check(isfinite(last_slot)),
 authorized_until timestamptz check(authorized_until is null or
  (last_slot is not null and authorized_until=last_slot+interval '15 minutes'))
);
alter table private.cancellation_retry_relay enable row level security;
revoke all on private.cancellation_retry_relay from public,anon,authenticated,service_role,
 still_cancellation_relay,still_entitlement_writer,still_qa_sandbox_writer,still_qa_sandbox_owner,still_analytics_eraser;

-- Check the login's effective application privileges, including column grants,
-- and reject role membership or changes to the single callable relay API.
create function private.cancellation_retry_relay_isolated() returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
 relay oid := to_regrole('still_cancellation_relay');
 owner_id oid := to_regrole('postgres');
 api oid := to_regnamespace('still_retry');
 redeem oid := to_regprocedure('still_retry.redeem()');
begin
 return current_user='postgres' and exists(select from pg_roles where oid=owner_id and not rolsuper)
  and exists(select from pg_roles where oid=relay and rolconnlimit=2
   and not (rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
   and rolconfig @> array['statement_timeout=10s','lock_timeout=1s','idle_in_transaction_session_timeout=10s'])
  and not exists(select from pg_auth_members where member=relay or (roleid=relay and member<>owner_id))
  and not has_database_privilege(relay,current_database(),'CREATE')
  and exists(select from pg_namespace n where n.oid=api and n.nspowner=owner_id
   and has_schema_privilege(relay,api,'USAGE')
   and not exists(select from aclexplode(n.nspacl) a where a.grantee<>owner_id
    and (a.grantee<>relay or a.privilege_type<>'USAGE' or a.is_grantable)))
  and not exists(select from pg_namespace n where n.nspname in
   ('auth','private','public','storage','supabase_migrations','still_lifecycle','still_retry','cron','extensions')
   and (has_schema_privilege(relay,n.oid,'CREATE') or (n.nspname='cron' and has_schema_privilege(relay,n.oid,'USAGE'))))
  and not exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname in ('auth','private','public','storage','supabase_migrations','still_lifecycle','still_retry')
    and (n.oid=api or (c.relkind in ('r','v','m','p','f') and
     (has_table_privilege(relay,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      or has_any_column_privilege(relay,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
     or (c.relkind='S' and has_sequence_privilege(relay,c.oid,'USAGE,SELECT,UPDATE'))))
  and exists(select from pg_proc p where p.oid=redeem and p.proowner=owner_id and p.prosecdef
   and p.proconfig=array['search_path=pg_catalog, pg_temp']::text[] and p.prorettype='text'::regtype
   and has_function_privilege(relay,p.oid,'EXECUTE')
   and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    where a.grantee<>owner_id and (a.grantee<>relay or a.is_grantable)))
  and not exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.oid<>redeem
   and (n.oid=api or (n.nspname in ('private','public','still_lifecycle','cron') and
    has_schema_privilege(relay,n.oid,'USAGE') and has_function_privilege(relay,p.oid,'EXECUTE')
    -- The hosted RLS hook inherits PUBLIC EXECUTE, but PostgreSQL cannot invoke a
    -- PL/pgSQL event_trigger as a SQL function. Pin its body and active binding.
    and not (n.nspname='public' and p.proname='rls_auto_enable' and p.pronargs=0
     and p.prokind='f' and p.prorettype='pg_catalog.event_trigger'::regtype and not p.proretset
     and p.proowner=owner_id and p.prosecdef and md5(p.prosrc)='99be20677b456ea8d3be47bdd44fb369'
     and exists(select from pg_language l where l.oid=p.prolang and l.lanname='plpgsql')
     and exists(select from pg_event_trigger e where e.evtfoid=p.oid and e.evtname='ensure_rls'
      and e.evtevent='ddl_command_end' and e.evtenabled='O')
     and not exists(select from aclexplode(p.proacl) x where x.grantee=relay))
    and not exists(select from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid
     and d.deptype='e' and n.nspname='public'))))
  and not exists(select from pg_class c where c.oid in ('private.cancellation_retry_relay'::regclass,
   'private.cancellation_retry_nonce'::regclass,'private.cancellation_retry_target'::regclass)
   and (c.relowner<>owner_id or not c.relrowsecurity or c.relforcerowsecurity
    or exists(select from aclexplode(c.relacl) a where a.grantee<>owner_id)
    or exists(select from pg_attribute t where t.attrelid=c.oid and t.attacl is not null)
    or exists(select from pg_policy where polrelid=c.oid)
    or exists(select from pg_trigger where tgrelid=c.oid and not tgisinternal)));
end $$;

create function private.cancellation_retry_relay_status(p_project_ref text) returns text
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare binding private.cancellation_retry_relay%rowtype; jobs integer; exact_job boolean;
begin
 if current_user<>'postgres' or current_database()<>'postgres'
  or private.cancellation_retry_relay_isolated() is not true then return 'relay-unsafe'; end if;
 if p_project_ref is null or p_project_ref collate "C" !~ '^[a-z]{20}$' then return 'target-mismatch'; end if;
 if exists(select from private.cancellation_retry_target) then return 'legacy-bound'; end if;
 if not exists(select from pg_extension where extname='pg_cron') then return 'pg-cron-missing'; end if;
 if (select count(*) from pg_depend d join pg_extension e on e.oid=d.refobjid
   where d.refclassid='pg_extension'::regclass and d.deptype='e' and d.objsubid=0 and
   ((e.extname='pg_cron' and
     ((d.classid='pg_class'::regclass and d.objid=to_regclass('cron.job')) or
      (d.classid='pg_proc'::regclass and d.objid=to_regprocedure('cron.schedule(text,text,text)'))))
    or (e.extname='pgcrypto' and d.classid='pg_proc'::regclass
      and d.objid=to_regprocedure('extensions.gen_random_bytes(integer)'))))<>3
  or exists(select from pg_roles r where (r.rolname in ('anon','authenticated','service_role') or left(r.rolname,6)='still_')
   and (has_schema_privilege(r.oid,'cron','CREATE') or has_schema_privilege(r.oid,'private','CREATE')
    or has_any_column_privilege(r.oid,'cron.job','INSERT,UPDATE')
    or has_table_privilege(r.oid,'cron.job','DELETE,TRUNCATE,TRIGGER'))) then return 'relay-unsafe'; end if;
 select * into binding from private.cancellation_retry_relay where singleton;
 if binding.singleton and (binding.project_ref<>p_project_ref or not exists(select from pg_database
   where datname=current_database() and oid=binding.database_id and datdba=binding.database_owner)) then
  return 'target-mismatch';
 end if;
 select count(*),bool_and(jobid=binding.job_id and jobname='still-retry-web-cancellations'
   and active is true and username='postgres' and database=current_database()
   and schedule='*/15 * * * *' and command='select private.authorize_cancellation_retry()')
 into jobs,exact_job from cron.job where jobname='still-retry-web-cancellations'
   or command like '%authorize_cancellation_retry%' or command like '%dispatch_cancellation_retry%';
 if binding.singleton is null and jobs=0 then return 'ready'; end if;
 if binding.singleton and jobs=1 and exact_job then return 'active'; end if;
 return 'schedule-mismatch';
end $$;

create function private.cancellation_retry_relay_active(p_project_ref text) returns boolean
language sql security invoker set search_path = pg_catalog, pg_temp as $$
 select private.cancellation_retry_relay_status(p_project_ref)='active'
$$;

create function private.activate_cancellation_retry_relay(p_project_ref text) returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare state text; scheduled bigint;
begin
 if current_user<>'postgres' or session_user<>'postgres' then raise exception 'relay_operator_required' using errcode='42501'; end if;
 -- Serialize with 0031 target insertion. The shared job name also prevents the
 -- original activation function from replacing an installed relay schedule.
 lock table private.cancellation_retry_target, private.cancellation_retry_relay in share row exclusive mode;
 state:=private.cancellation_retry_relay_status(p_project_ref);
 if state='active' then return true; end if;
 if state is distinct from 'ready' then raise exception 'relay_activation_refused'; end if;
 scheduled:=cron.schedule('still-retry-web-cancellations','*/15 * * * *','select private.authorize_cancellation_retry()');
 insert into private.cancellation_retry_relay(singleton,project_ref,database_id,database_owner,job_id)
  select true,p_project_ref,oid,datdba,scheduled from pg_database where datname=current_database();
 if private.cancellation_retry_relay_active(p_project_ref) is not true then raise exception 'relay_schedule_mismatch'; end if;
 return true;
end $$;

create function private.authorize_cancellation_retry() returns boolean
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare binding private.cancellation_retry_relay%rowtype; slot timestamptz;
begin
 if current_user<>'postgres' or session_user<>'postgres' then return false; end if;
 select * into binding from private.cancellation_retry_relay where singleton for update skip locked;
 if not found or private.cancellation_retry_relay_active(binding.project_ref) is not true then return false; end if;
 delete from private.cancellation_retry_nonce where expires_at<=clock_timestamp();
 if not exists(select from private.pending_subscription_cancellations)
  or exists(select from private.cancellation_retry_nonce) then return false; end if;
 slot:=date_bin(interval '15 minutes',clock_timestamp(),timestamptz '2000-01-01 00:00:00+00');
 if binding.last_slot>=slot then return false; end if;
 update private.cancellation_retry_relay set last_slot=slot,authorized_until=slot+interval '15 minutes' where singleton;
 return true;
end $$;

create function still_retry.redeem() returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare binding private.cancellation_retry_relay%rowtype; token text;
begin
 if session_user<>'still_cancellation_relay' or not exists(select from pg_roles
    where rolname=session_user and rolcanlogin) then raise exception 'relay_login_required' using errcode='42501'; end if;
 select * into binding from private.cancellation_retry_relay where singleton for update skip locked;
 if not found then return null; end if;
 if private.cancellation_retry_relay_active(binding.project_ref) is not true then raise exception 'relay_not_active'; end if;
 if binding.authorized_until is null then return null; end if;
 update private.cancellation_retry_relay set authorized_until=null where singleton;
 if binding.last_slot>clock_timestamp() or binding.authorized_until<=clock_timestamp()
   or not exists(select from private.pending_subscription_cancellations) then return null; end if;
 delete from private.cancellation_retry_nonce where expires_at<=clock_timestamp();
 if exists(select from private.cancellation_retry_nonce) then return null; end if;
 token:=encode(extensions.gen_random_bytes(32),'hex');
 insert into private.cancellation_retry_nonce(singleton,token_hash,expires_at)
  values(true,sha256(convert_to(token,'UTF8')),clock_timestamp()+interval '2 minutes');
 return token;
end $$;

revoke all on function private.cancellation_retry_relay_isolated(),private.cancellation_retry_relay_status(text),
 private.cancellation_retry_relay_active(text),private.activate_cancellation_retry_relay(text),
 private.authorize_cancellation_retry(),still_retry.redeem()
 from public,anon,authenticated,service_role,still_cancellation_relay,still_entitlement_writer,
 still_analytics_eraser,still_qa_sandbox_writer,still_qa_sandbox_owner;
grant execute on function still_retry.redeem() to still_cancellation_relay;
do $$
begin
 if private.cancellation_retry_relay_isolated() is not true then raise exception 'relay_privileges_exceed_scope'; end if;
end $$;
commit;
