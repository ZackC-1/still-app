-- Admit the reviewed QA candidate to an already active sandbox. Preserve every
-- earlier policy, operation and cutoff in both environments. No switch is writable.
\getenv still_operation_expected_revision STILL_OPERATION_EXPECTED_REVISION
\getenv still_operation_policy_body STILL_OPERATION_POLICY_BODY
begin;
select pg_catalog.set_config('still_operation.expected_revision', :'still_operation_expected_revision', true) is not null and pg_catalog.set_config('still_operation.policy_body', :'still_operation_policy_body', true) is not null as configured;
do $$
declare
  v_additions constant jsonb := '[{"surface":"chrome_desktop","build":"3.1.2.1524"},{"surface":"firefox_desktop","build":"3.1.2.1524"},{"surface":"firefox_android","build":"3.1.2.1524"},{"surface":"apple_mobile_host","build":"3.1.0"},{"surface":"apple_macos_host","build":"3.1.0"}]';
  v_operator constant uuid := '00000000-0000-0000-0000-000000000000';
  v_expected constant bigint := 20;
  v_operation uuid := pg_catalog.gen_random_uuid();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_current bigint;
  v_prior text;
  v_body text;
  v_preserved jsonb;
begin
  if current_user <> 'postgres' or session_user <> 'postgres' then
    raise exception 'QP000 operator role required' using errcode = 'QP000';
  end if;
  if pg_catalog.current_setting('still_operation.expected_revision') !~ '^(0|[1-9][0-9]{0,15})$' then
    raise exception 'QP005 expected revision input invalid' using errcode = 'QP005';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('still-product-policy:sales:sandbox', 0));
  lock table private.product_policy_operations, private.product_policy_revisions, private.paid_cutoff
    in share row exclusive mode;
  select r.revision, r.body into v_current, v_prior from private.product_policy_revisions r
    where r.namespace = 'sales' and r.environment = 'sandbox' order by r.revision desc limit 1;
  if v_current is distinct from v_expected
     or pg_catalog.current_setting('still_operation.expected_revision') <> v_expected::text then
    raise exception 'QP001 stale sandbox sales revision' using errcode = 'QP001';
  end if;
  if pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_prior,'UTF8')),'hex') <> '2b610b38a1d8052301edcc3d105b6e6abcb2d73e6d362f967ca26bfd2be39658'
     or not private.product_policy_sales_activates(v_prior) then
    raise exception 'QP006 unreviewed sandbox policy' using errcode = 'QP006';
  end if;
  if (select pg_catalog.count(*) from private.paid_cutoff c
       where c.product = 'still-free-v2'
       and c.benefits = array['facebook.reels', 'instagram.reels', 'tiktok.all', 'youtube.shorts']::text[]) <> 2 then
    raise exception 'QP007 expected both reviewed cutoffs' using errcode = 'QP007';
  end if;
  v_body := private.product_policy_render('sales', v_prior::jsonb || pg_catalog.jsonb_build_object(
    'revision', v_expected + 1, 'builds', (v_prior::jsonb -> 'builds') || v_additions));
  if private.product_policy_body_valid('sales', 'sandbox', v_expected + 1, v_body) is not true
     or pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_body,'UTF8')),'hex') <> '8082aa1a996a142c687e40ea111f76704f380fbc9e31bafa786e8d010cf3d94e' then
    raise exception 'QP002 invalid sandbox build append' using errcode = 'QP002';
  end if;
  if v_body is distinct from pg_catalog.current_setting('still_operation.policy_body') then
    raise exception 'QP003 body differs from approved plan' using errcode = 'QP003';
  end if;
  v_preserved := pg_catalog.jsonb_build_array(
    (select pg_catalog.jsonb_agg(c order by c.environment) from private.paid_cutoff c),
    (select pg_catalog.jsonb_agg(r order by r.namespace,r.environment,r.revision)
      from private.product_policy_revisions r where r.operation_id <> v_operation),
    (select pg_catalog.jsonb_agg(o order by o.operation_id)
      from private.product_policy_operations o where o.operation_id <> v_operation));
  insert into private.product_policy_operations (operation_id, kind, namespace, environment,
    owner_subject, expected_revision, body, preview_hash, rollback_of, created_at, expires_at,
    status, applied_revision, applied_at)
  values (v_operation, 'apply', 'sales', 'sandbox', v_operator, v_expected, v_body,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws(E'\n',
      'still-protected-operation-1', v_operation::text, 'sales', 'sandbox', v_expected::text, v_body),
      'UTF8')), 'hex'),
    null, v_now, v_now, 'applied', v_expected + 1, v_now);
  insert into private.product_policy_revisions (namespace, environment, revision, body, operation_id, published_at)
  values ('sales', 'sandbox', v_expected + 1, v_body, v_operation, v_now);
  if v_preserved is distinct from pg_catalog.jsonb_build_array(
    (select pg_catalog.jsonb_agg(c order by c.environment) from private.paid_cutoff c),
    (select pg_catalog.jsonb_agg(r order by r.namespace,r.environment,r.revision)
      from private.product_policy_revisions r where r.operation_id <> v_operation),
    (select pg_catalog.jsonb_agg(o order by o.operation_id)
      from private.product_policy_operations o where o.operation_id <> v_operation))
     or not exists (select 1 from private.product_policy_revisions r
       where r.operation_id = v_operation and r.namespace = 'sales' and r.environment = 'sandbox'
       and r.revision = v_expected + 1 and r.body = v_body) then
    raise exception 'QP008 policy preservation failed' using errcode = 'QP008';
  end if;
  perform pg_catalog.set_config('still_operation.outcome',
    pg_catalog.json_build_object('revision', v_expected + 1, 'cutoff', 'unchanged')::text, true);
end
$$;
select pg_catalog.current_setting('still_operation.outcome');
commit;
