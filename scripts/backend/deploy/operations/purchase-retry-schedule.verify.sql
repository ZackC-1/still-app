-- One boolean only. Use the same project binding in a read-only transaction.
\unset retry_ref
\getenv retry_ref STILL_OPERATION_RETRY_PROJECT_REF
\if :{?retry_ref}
select private.cancellation_retry_relay_active($1::text) \bind :retry_ref \g
\else
select false;
\endif
