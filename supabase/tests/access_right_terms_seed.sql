-- Disposable migration rehearsal only, on the last pre-terms schema.
begin;
do $$
begin
 if session_user <> 'postgres' or current_user <> 'postgres'
  or not exists(select 1 from pg_roles where rolname=current_user and not rolsuper and rolcreaterole)
  or current_setting('server_version_num')::integer < 170000
  or (select max(version) from supabase_migrations.schema_migrations) is distinct from '0030' then
  raise exception 'expected ordinary PostgreSQL 17 rehearsal operator at 0030';
 end if;
end;
$$;
insert into auth.users(id,email,email_confirmed_at)
select ('00310000-0000-4000-8000-00000000000'||i)::uuid, 'terms-'||i||'@example.invalid', now()
 from generate_series(1,6) i;
insert into private.access_rights(environment,provider_key,provider_product,holder,active,verified_at,provider_source) values
 ('production',repeat('31',32),'still_sync','00310000-0000-4000-8000-000000000001',true,101,'revenuecat'),
 ('production',repeat('32',32),'still_pro_v3','00310000-0000-4000-8000-000000000002',false,102,'revenuecat'),
 ('production',repeat('33',32),'still_pro_v3','00310000-0000-4000-8000-000000000003',false,103,'apple'),
 ('sandbox',repeat('34',32),'still_pro_v3',null,false,0,'apple'),
 ('production',repeat('35',32),'still_sync',null,false,105,'revenuecat');
insert into private.apple_access_link_operations(operation_id,environment,provider_key,target_holder,expected_revision,resulting_revision,status)
 values(gen_random_uuid(),'production',repeat('36',32),'00310000-0000-4000-8000-000000000004',0,1,'linked');
insert into private.production_purchase_operations(operation_id,holder,configuration_hash)
 values('00310000-0000-4000-8000-000000000011','00310000-0000-4000-8000-000000000001',repeat('11',32));
insert into private.qa_sandbox_purchase_operations(operation_id,holder,configuration_hash)
 values('00310000-0000-4000-8000-000000000012','00310000-0000-4000-8000-000000000002',repeat('12',32));
commit;
