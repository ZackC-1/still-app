-- Read-only. One row, one column: {"unadopted": n}, the number of production checkout operations
-- whose configuration fingerprint the checkout server has not adopted (migration 0030). Such an
-- operation still carries the legacy fingerprint, which a Price switch would change, stranding it.
-- The purchase-secrets rotation refuses a Price switch unless this is 0. Counts only, never a value.
select pg_catalog.json_build_object('unadopted', (
  select pg_catalog.count(*) from private.production_purchase_operations o
  where not exists (
    select 1 from private.production_checkout_bindings b where b.configuration_hash = o.configuration_hash
  )
))::text as result;
