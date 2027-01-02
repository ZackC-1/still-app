-- The upgrade from 0032 must preserve every buyer, pending cancellation, existing
-- dispatch target and outstanding grant. Only private counts and fingerprints leave SQL.
select pg_catalog.jsonb_build_object(
 'private.access_rights',(select pg_catalog.count(*) from private.access_rights),
 'private.access_rights.fingerprint',(select pg_catalog.md5(coalesce(jsonb_agg(to_jsonb(r) order by right_id)::text,'[]')) from private.access_rights r),
 'private.apple_access_observations',(select pg_catalog.count(*) from private.apple_access_observations),
 'private.apple_access_observations.fingerprint',(select pg_catalog.md5(coalesce(jsonb_agg(to_jsonb(o) order by right_id)::text,'[]')) from private.apple_access_observations o),
 'private.production_purchase_operations',(select count(*) from private.production_purchase_operations),
 'private.production_purchase_operations.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(op) order by operation_id)::text,'[]')) from private.production_purchase_operations op),
 'private.qa_sandbox_purchase_operations',(select count(*) from private.qa_sandbox_purchase_operations),
 'private.qa_sandbox_purchase_operations.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(op) order by operation_id)::text,'[]')) from private.qa_sandbox_purchase_operations op),
 'private.pending_subscription_cancellations',(select count(*) from private.pending_subscription_cancellations),
 'private.pending_subscription_cancellations.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(c) order by environment,subscription_id)::text,'[]')) from private.pending_subscription_cancellations c),
 'private.cancellation_retry_target',(select count(*) from private.cancellation_retry_target),
 'private.cancellation_retry_target.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(c) order by singleton)::text,'[]')) from private.cancellation_retry_target c),
 'private.cancellation_retry_nonce',(select count(*) from private.cancellation_retry_nonce),
 'private.cancellation_retry_nonce.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(c) order by singleton)::text,'[]')) from private.cancellation_retry_nonce c)
)::text;
