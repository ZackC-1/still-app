-- The pre-0031 projection must be identical on both sides, including every detached payment.
with rights as (
 select right_id,environment,provider_key,provider_product,holder,ownership_revision,active,verified_at,provider_source
 from private.access_rights
)
select jsonb_build_object(
 'private.access_rights',(select count(*) from rights),
 'private.access_rights.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(r) order by right_id)::text,'[]')) from rights r),
 'private.apple_access_observations',(select count(*) from private.apple_access_observations),
 'private.apple_access_observations.fingerprint',(select md5(coalesce(jsonb_agg(to_jsonb(o) order by right_id)::text,'[]')) from private.apple_access_observations o)
)::text;
