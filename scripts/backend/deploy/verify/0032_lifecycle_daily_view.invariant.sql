-- Group planning runs before 0031 creates the ledger. Preserve the complete pre-0031
-- projection, including detached payments, without depending on any new relation.
-- Model the three defaults before 0031. Real values override them, so even a
-- newly populated billing reference or a reclassified historical payment fails.
with rights as (
 select right_id,environment,provider_key,provider_product,holder,ownership_revision,active,verified_at,provider_source
 from private.access_rights
)
select pg_catalog.jsonb_build_object(
 'private.access_rights',(select pg_catalog.count(*) from rights),
 'private.access_rights.fingerprint',(select pg_catalog.md5(coalesce(jsonb_agg(to_jsonb(r) order by right_id)::text,'[]')) from rights r),
 'private.apple_access_observations',(select pg_catalog.count(*) from private.apple_access_observations),
 'private.apple_access_observations.fingerprint',(select pg_catalog.md5(coalesce(jsonb_agg((to_jsonb(o)-array['period_transaction','period_start','period_signed','period_refunded']) order by right_id)::text,'[]')) from private.apple_access_observations o),
 'private.production_purchase_operations',(select count(*) from private.production_purchase_operations),
 'private.production_purchase_operations.fingerprint',(select md5(coalesce(jsonb_agg((jsonb_build_object('term','lifetime','subscription_ended',false,'detached_billing',null)||to_jsonb(op)) order by operation_id)::text,'[]')) from private.production_purchase_operations op),
 'private.qa_sandbox_purchase_operations',(select count(*) from private.qa_sandbox_purchase_operations),
 'private.qa_sandbox_purchase_operations.fingerprint',(select md5(coalesce(jsonb_agg((jsonb_build_object('term','lifetime','subscription_ended',false,'detached_billing',null)||to_jsonb(op)) order by operation_id)::text,'[]')) from private.qa_sandbox_purchase_operations op)
)::text;
