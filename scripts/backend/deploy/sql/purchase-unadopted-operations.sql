-- Read-only. One row, one column: {"swept": b, "unadopted": n}. swept is whether the checkout server
-- has ever run its adoption sweep (migration 0030, production_checkout_bindings). unadopted counts the
-- unresolved production checkout operations (any status but the terminal refunded and closed_unpaid)
-- that still carry a legacy fingerprint a sweep recorded: the old code wrote them after that sweep, and
-- a Price switch changes the legacy fingerprint, so it would strand them. Operations stranded earlier
-- on other fingerprints, and resolved ones, are not counted: a switch changes nothing for them.
-- The purchase-secrets rotation refuses a Price switch unless swept is true and unadopted is 0.
-- Counts only, never a value.
select pg_catalog.json_build_object(
  'swept', exists (select 1 from private.production_checkout_bindings),
  'unadopted', (
    select pg_catalog.count(*) from private.production_purchase_operations o
    where o.status not in ('refunded', 'closed_unpaid')
      and exists (select 1 from private.production_checkout_bindings b where b.legacy_hash = o.configuration_hash)
  )
)::text as result;
