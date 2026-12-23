-- Read-only structural, source and privilege check. Returns fixed issue codes only.
with expected(signature,body_md5,is_definer,allowed_role) as (values
 ('private.production_checkout_price(uuid)','b18b1f985c439eeeec17376dda8c1f38',false,'none'),
 ('public.production_prepare_checkout_operation_accepting(uuid,uuid,text,text[],text,text)',case when exists(select from supabase_migrations.schema_migrations where version='0031') then '75c7c5b064b432dc668adf5de063d791' else '1d9049a3e5ce22ddae26f764a0a61e04' end,true,'still_entitlement_writer'),
 ('public.production_claim_priced_checkout(uuid,uuid,text,text,text,text,bigint,text,text)','648594a3e8733692a6e754c90a833c5b',true,'still_entitlement_writer'),
 ('public.production_read_priced_checkout_operation(uuid,uuid)',case when exists(select from supabase_migrations.schema_migrations where version='0031') then '948b39795d1c615b11c5c1bb6b58017d' else '1f4f019e8b61c0403ed28c395c7f1979' end,true,'still_entitlement_writer'),
 ('public.production_adopt_checkout_binding(text,text)','c0ac1078f2312f46bee1d593c07300c1',true,'still_entitlement_writer'),
 ('public.production_close_unstarted_checkout(uuid,uuid,text)',case when exists(select from supabase_migrations.schema_migrations where version='0031') then '316a293b744853a7d83b9e89b859a129' else 'b9ab648d4e1b0e560bf812a4d8ab86a6' end,true,'still_entitlement_writer')
), routines as (
 select e.*,p.* from expected e left join pg_catalog.pg_proc p on p.oid=pg_catalog.to_regprocedure(e.signature)
), issues(code) as (
 select 'routine_missing_or_changed' from routines where oid is null or md5(prosrc)<>body_md5
  or prosecdef is distinct from is_definer or proconfig is distinct from array['search_path=pg_catalog, pg_temp']::text[]
  or proowner is distinct from (select oid from pg_catalog.pg_roles where rolname='postgres' and not rolsuper)
  or prolang is distinct from (select oid from pg_catalog.pg_language where lanname='plpgsql')
 union all select 'unexpected_routine_grant' from routines r cross join lateral pg_catalog.aclexplode(coalesce(r.proacl,pg_catalog.acldefault('f',r.proowner))) a
  where a.grantee<>r.proowner and not (a.grantee=coalesce((select oid from pg_catalog.pg_roles where rolname=r.allowed_role),0) and a.grantee<>0 and a.privilege_type='EXECUTE' and not a.is_grantable)
 union all select 'required_grant_missing' from routines where allowed_role<>'none' and not coalesce(pg_catalog.has_function_privilege(allowed_role,oid,'execute'),false)
 union all select 'table_missing_or_unprotected' where not exists(select 1 from pg_catalog.pg_class where oid=to_regclass('private.production_checkout_prices') and relrowsecurity
  and relowner=(select oid from pg_catalog.pg_roles where rolname='postgres'))
 union all select 'unexpected_table_grant' from pg_catalog.pg_class c cross join lateral pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
  where c.oid=to_regclass('private.production_checkout_prices') and a.grantee<>c.relowner
 union all select 'unexpected_table_policy' where exists(select 1 from pg_catalog.pg_policy where polrelid=to_regclass('private.production_checkout_prices'))
 union all select 'unexpected_table_trigger' where exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.production_checkout_prices') and not tgisinternal)
 union all select 'operation_reference' where not exists(select 1 from pg_catalog.pg_constraint c
  where c.conrelid=to_regclass('private.production_checkout_prices') and c.contype='f' and c.convalidated and c.confdeltype='c'
  and c.confrelid=to_regclass('private.production_purchase_operations') and c.conkey=array[(select attnum from pg_catalog.pg_attribute where attrelid=c.conrelid and attname='operation_id')]::int2[])
 union all select 'unexpected_columns' where (select array_agg(attname::text order by attname) from pg_catalog.pg_attribute
  where attrelid=to_regclass('private.production_checkout_prices') and attnum>0 and not attisdropped)
  is distinct from array['amount_minor','currency','operation_id','price_id','recorded_at']::text[]
 union all select 'value_constraints' where (select count(*) from pg_catalog.pg_constraint where conrelid=to_regclass('private.production_checkout_prices') and contype='c' and convalidated
  and conname in ('production_checkout_prices_price_id_check','production_checkout_prices_amount_minor_check','production_checkout_prices_currency_check'))<>3
 union all select 'original_routines_changed' where (select md5(prosrc) from pg_catalog.pg_proc where oid=to_regprocedure('public.production_claim_checkout_creation(uuid,uuid,text,text,text)')) is distinct from case when exists(select from supabase_migrations.schema_migrations where version='0031') then '68ba380841afde14a706e322a4d4bfde' else '936ddcc137f101c8464b4f9e510d062d' end
  or (select md5(prosrc) from pg_catalog.pg_proc where oid=to_regprocedure('public.production_claim_checkout_with_analytics(uuid,uuid,text,text,text,text)')) is distinct from '7b0ee89d26a0e3fd26f05e19ddff1b8b'
  or (select md5(prosrc) from pg_catalog.pg_proc where oid=to_regprocedure('public.production_prepare_checkout_operation(uuid,uuid,text,text,text)')) is distinct from case when exists(select from supabase_migrations.schema_migrations where version='0031') then '6b3b7d3e286f65f56281d99cde0889a6' else '7b578eabab3c3d2bd0fe5598cf8c614c' end
  or (select md5(prosrc) from pg_catalog.pg_proc where oid=to_regprocedure('public.production_read_checkout_operation(uuid,uuid)')) is distinct from case when exists(select from supabase_migrations.schema_migrations where version='0031') then '56cded79928dd33d9c31f6cd170ba95a' else '381e90dc15fff01d55acad2d639982c1' end
 union all select 'bindings_table_missing_or_unprotected' where not exists(select 1 from pg_catalog.pg_class where oid=to_regclass('private.production_checkout_bindings') and relrowsecurity
  and relowner=(select oid from pg_catalog.pg_roles where rolname='postgres'))
 union all select 'unexpected_bindings_grant' from pg_catalog.pg_class c cross join lateral pg_catalog.aclexplode(coalesce(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
  where c.oid=to_regclass('private.production_checkout_bindings') and a.grantee<>c.relowner
 union all select 'unexpected_bindings_policy_or_trigger' where exists(select 1 from pg_catalog.pg_policy where polrelid=to_regclass('private.production_checkout_bindings'))
  or exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.production_checkout_bindings') and not tgisinternal)
 union all select 'unexpected_bindings_columns' where (select array_agg(attname::text order by attname) from pg_catalog.pg_attribute
  where attrelid=to_regclass('private.production_checkout_bindings') and attnum>0 and not attisdropped)
  is distinct from array['adopted_at','configuration_hash','legacy_hash']::text[]
 union all select 'bindings_constraints' where (select count(*) from pg_catalog.pg_constraint where conrelid=to_regclass('private.production_checkout_bindings') and contype='c' and convalidated
  and conname in ('production_checkout_bindings_configuration_hash_check','production_checkout_bindings_legacy_hash_check'))<>2
  or not exists(select 1 from pg_catalog.pg_constraint c where c.conrelid=to_regclass('private.production_checkout_bindings') and c.contype='p'
   and (select array_agg(a.attname::text order by a.attname) from pg_catalog.pg_attribute a where a.attrelid=c.conrelid and a.attnum=any(c.conkey))
    =array['configuration_hash','legacy_hash']::text[])
 union all select 'migration_version' where not exists(select 1 from supabase_migrations.schema_migrations where version='0030')
)
select coalesce(json_agg(distinct code order by code),'[]'::json) as issues from issues;
