-- Rotation must not consume an intent, change its urgency or reset its age.
select jsonb_build_object(
 'private.pending_subscription_cancellations',count(*),
 'private.pending_subscription_cancellations.fingerprint',md5(coalesce(jsonb_agg(to_jsonb(c) order by environment,subscription_id)::text,'[]'))
)::text from private.pending_subscription_cancellations c;
