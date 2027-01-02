-- The runner binds the already verified, current production database project ref.
-- Requires psql 16+, ON_ERROR_STOP, --single-transaction, and no command echo.
\unset retry_ref
\getenv retry_ref STILL_OPERATION_RETRY_PROJECT_REF
\if :{?retry_ref}
select private.activate_cancellation_retry_relay($1::text) \bind :retry_ref \g
\else
do $$ begin raise exception 'cancellation_retry_target_missing'; end $$;
\endif
