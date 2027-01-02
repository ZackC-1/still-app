-- Additive migration: existing payment, analytics attribution and rights records must be unchanged.
select pg_catalog.jsonb_build_object(
 'private.production_purchase_operations',(select pg_catalog.count(*) from private.production_purchase_operations),
 'private.production_purchase_operations.fingerprint',(select pg_catalog.md5(coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(r) order by pg_catalog.to_jsonb(r)::text)::text,'[]')) from private.production_purchase_operations r),
 'private.purchase_analytics_attribution',(select pg_catalog.count(*) from private.purchase_analytics_attribution),
 'private.purchase_analytics_attribution.fingerprint',(select pg_catalog.md5(coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(r) order by pg_catalog.to_jsonb(r)::text)::text,'[]')) from private.purchase_analytics_attribution r),
 'private.access_rights',(select pg_catalog.count(*) from private.access_rights),
 'private.access_rights.fingerprint',(select pg_catalog.md5(coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(r) order by pg_catalog.to_jsonb(r)::text)::text,'[]')) from private.access_rights r)
)::text;
