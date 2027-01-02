-- Only the precise enabled revision 23 may advance. The exact resulting
-- revision 24 is the only idempotent success. Any other state stops the runner.
with target as (
  select :'still_operation_policy_body'::text as body
), history as (
  select r.revision,r.body,r.operation_id from private.product_policy_revisions r
   where r.namespace='sales' and r.environment='sandbox'
), issues(code) as (
  select 'qa_cutoffs_unverified' where (select pg_catalog.count(*) from private.paid_cutoff c
    where c.environment in ('sandbox','production') and c.product='still-free-v2'
      and c.benefits=array['facebook.reels', 'instagram.reels', 'tiktok.all', 'youtube.shorts']::text[])<>2
  union all
  select 'qa_prior_policy_unverified' where not exists (select 1 from history h where h.revision=23
    and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(h.body,'UTF8')),'hex')='b11454934d860b28db5ca0afb0d1086b3d1e21c2d004af598c127ff2623eda20')
  union all
  select 'qa_append_target_unverified' from target t
    where pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(t.body,'UTF8')),'hex')<>'86c5a1a07ff5cca728b7dbfce47062523fb6372ffc0d86585b2f30e72b19682b'
  union all
  select 'qa_append_pending' where (select max(revision) from history)=23
  union all
  select 'qa_unexpected_revision' where (select max(revision) from history) is distinct from 23
    and ((select max(revision) from history) is distinct from 24 or not exists (
      select 1 from history h join private.product_policy_operations o on h.operation_id=o.operation_id
      cross join target t where h.revision=24 and h.body=t.body and o.body=t.body
       and o.kind='apply' and o.status='applied' and o.environment='sandbox' and o.namespace='sales'
       and o.expected_revision=23 and o.applied_revision=24 and o.owner_subject='00000000-0000-0000-0000-000000000000'))
)
select coalesce(pg_catalog.json_agg(i.code order by i.code collate "C"), '[]'::json)::text from issues i;
