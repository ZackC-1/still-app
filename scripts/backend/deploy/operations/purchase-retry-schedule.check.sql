-- Only the owner checks the binding. Return a closed status without project details.
\unset retry_ref
\getenv retry_ref STILL_OPERATION_RETRY_PROJECT_REF
\if :{?retry_ref}
select private.cancellation_retry_relay_status($1::text) \bind :retry_ref \g
\else
select 'target-mismatch';
\endif
