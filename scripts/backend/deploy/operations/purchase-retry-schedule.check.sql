-- Read-only preflight. Always report a closed status, never the project ref, job body or grants.
-- Branch before touching cron.job so a missing extension is a recognisable blocker.
\unset retry_ref
\getenv retry_ref STILL_OPERATION_RETRY_PROJECT_REF
select exists(select from pg_catalog.pg_extension where extname='pg_cron') as has_cron,
       exists(select from pg_catalog.pg_extension where extname='pg_net') as has_net \gset
\if :has_cron
  \if :has_net
    select case
      when private.cancellation_retry_transport_ready() is not true then 'transport-unsafe'
      when exists(select from private.cancellation_retry_target where project_ref is distinct from $1::text)
        then 'target-mismatch'
      when private.cancellation_retry_active($1::text) then 'active'
      when exists(select from cron.job where jobname='still-retry-web-cancellations') then 'schedule-mismatch'
      else 'ready'
    end \bind :retry_ref \g
  \else
    select 'pg-net-missing';
  \endif
\else
  select 'pg-cron-missing';
\endif
