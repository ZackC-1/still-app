-- Safe on the grouped pre-0031 plan baseline. Only issue codes leave the database.
with authority as (
 select (select oid from pg_roles where rolname='postgres' and not rolsuper) as owner_id,
  (select oid from pg_roles where rolname='still_lifecycle_reader' and not
    (rolsuper or rolinherit or rolcanlogin or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)) as reader,
  (select oid from pg_roles where rolname='still_lifecycle_reporter' and not
    (rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
    and rolconnlimit=2 and rolconfig @> array['default_transaction_read_only=on','statement_timeout=15s','lock_timeout=1s']) as reporter,
  (select oid from pg_namespace where nspname='still_lifecycle') as ns
), expected(name,definition,visible) as (values
 ('cancellation_watch','6b5a05848194651eca8d882dea51706a',true),
 ('calendar','42485c2dc9a789d6eb60dbae47f5c923',false),
 ('trial_windows','cebda5a0d3875479ac62861ae5733da5',false),
 ('daily','1a8e4730e302d9c39736a25846eae6ca',true),
 ('trial_cohorts','0bd8a93b4624b8835f7ffab431884d6d',true)
), objects as (
 select e.*, a.*, c.oid,c.relkind,c.reloptions,c.relowner,c.relacl
 from expected e cross join authority a left join pg_class c on c.relnamespace=a.ns and c.relname=e.name
), issues(code) as (
 select 'migration_version' where not exists(select from supabase_migrations.schema_migrations where version='0032')
 union all select 'reporting_reader' from authority a where reader is null
  or not exists(select from pg_auth_members where roleid=a.reader and member=a.owner_id and set_option and not inherit_option)
  or a.reporter is null
  or not exists(select from pg_auth_members where roleid=a.reader and member=a.reporter and set_option and not inherit_option and not admin_option)
  or exists(select from pg_auth_members where member=a.reader or (roleid=a.reader and (member not in (a.owner_id,a.reporter) or inherit_option))
    or (member=a.reporter and (roleid<>a.reader or inherit_option or admin_option)) or (roleid=a.reporter and member<>a.owner_id))
 union all select 'reporting_schema' from authority a where ns is null or not exists(
  select from pg_namespace n where n.oid=a.ns and n.nspowner=a.owner_id and has_schema_privilege(a.reader,n.oid,'USAGE'))
  or exists(select from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) x
    where n.oid=a.ns and x.grantee<>n.nspowner and
     (x.grantee is distinct from a.reader or x.privilege_type<>'USAGE' or x.is_grantable))
 union all select 'reporting_object' from authority a
  where exists(select from pg_class c where c.relnamespace=a.ns and c.relkind<>'i' and c.relname not in
    ('coverage','calendar','trial_windows','daily','trial_cohorts','cancellation_watch'))
   or exists(select from pg_proc where pronamespace=a.ns)
   or not exists(select from pg_class c where c.relnamespace=a.ns and c.relname='coverage'
     and c.relkind='r' and c.relowner=a.owner_id and c.relrowsecurity
     and not exists(select from aclexplode(c.relacl) x where x.grantee<>c.relowner))
 union all select 'reporting_view' from objects o where o.oid is null or o.relkind<>'v'
   or o.relowner is distinct from o.owner_id or o.reloptions is distinct from array['security_barrier=true']::text[]
   or md5(pg_get_viewdef(o.oid,false)) is distinct from o.definition
 union all select 'reporting_grant' from objects o where
  exists(select from aclexplode(coalesce(o.relacl,acldefault('r',o.relowner))) x where x.grantee<>o.relowner
   and (not o.visible or x.grantee is distinct from o.reader or x.privilege_type<>'SELECT' or x.is_grantable))
  or (o.visible and not exists(select from aclexplode(o.relacl) x where x.grantee=o.reader and x.privilege_type='SELECT'))
 union all select 'reporting_column_grant' from authority a where exists(
  select from pg_attribute t join pg_class c on c.oid=t.attrelid where c.relnamespace=a.ns and t.attacl is not null)
 union all select 'reader_extra_access' from authority a where exists(
  select from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where c.relkind in ('r','v','m','p','f') and n.nspname in ('auth','private','public','storage','supabase_migrations','still_lifecycle')
   and (has_table_privilege(a.reporter,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
    or has_any_column_privilege(a.reporter,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
    or has_table_privilege(a.reader,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
    or has_any_column_privilege(a.reader,c.oid,'INSERT,UPDATE,REFERENCES')
    or ((n.oid<>a.ns or c.relname not in ('daily','trial_cohorts','cancellation_watch')) and has_any_column_privilege(a.reader,c.oid,'SELECT'))))
)
select coalesce(json_agg(distinct code order by code),'[]'::json) as issues from issues;
