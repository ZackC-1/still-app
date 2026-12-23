-- Only the precise enabled revision 20 may advance. The exact resulting
-- revision 21 is the only idempotent success. Any other state stops the runner.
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
  select 'qa_prior_policy_unverified' where not exists (select 1 from history h where h.revision=20
    and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(h.body,'UTF8')),'hex')='2b610b38a1d8052301edcc3d105b6e6abcb2d73e6d362f967ca26bfd2be39658')
  union all
  select 'qa_append_target_unverified' from target t
    where pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(t.body,'UTF8')),'hex')<>'8082aa1a996a142c687e40ea111f76704f380fbc9e31bafa786e8d010cf3d94e'
  union all
  select 'qa_append_pending' where (select max(revision) from history)=20
  union all
  select 'qa_unexpected_revision' where (select max(revision) from history) is distinct from 20
    and ((select max(revision) from history) is distinct from 21 or not exists (
      select 1 from history h join private.product_policy_operations o on h.operation_id=o.operation_id
      cross join target t where h.revision=21 and h.body=t.body and o.body=t.body
       and o.kind='apply' and o.status='applied' and o.environment='sandbox' and o.namespace='sales'
       and o.expected_revision=20 and o.applied_revision=21 and o.owner_subject='00000000-0000-0000-0000-000000000000'))
)
select coalesce(pg_catalog.json_agg(i.code order by i.code collate "C"), '[]'::json)::text from issues i;
