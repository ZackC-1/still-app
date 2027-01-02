// Run with node supabase/tests/cancellation_retry_relay_catalog.mjs and a cached postgres:17-alpine.
// Only the isolated fixture admin can create an event trigger. The migration runs as the
// ordinary postgres role. No server address, credentials, network, volumes or port bindings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const migration = read("../migrations/0033_cancellation_retry_relay.sql");
const verifier = read("../../scripts/backend/deploy/verify/0033_cancellation_retry_relay.sql");
const md5 = text => createHash("md5").update(text).digest("hex");
const guardHash = sql => md5(sql.match(/create function private\.cancellation_retry_relay_isolated\(\).*?as \$\$(.*?)\$\$;/s)[1]);
const pin = "99be20677b456ea8d3be47bdd44fb369";
const fixtureBody = "begin return; end";
assert.ok(verifier.includes(guardHash(migration)) && verifier.includes(pin) && migration.includes(pin));

// Substitute only this inert fixture's body fingerprint and the verifier's resulting guard
// fingerprint in memory. First exercise the unmodified pair and reject that same foreign body.
const synthetic = migration.replace(pin, md5(fixtureBody));
const syntheticGate = verifier.replace(pin, md5(fixtureBody)).replace(guardHash(migration), guardHash(synthetic));
const bootstrap = `
create role postgres login createrole;
alter database postgres owner to postgres;
create role anon;
create role authenticated;
create role service_role;
create role still_entitlement_writer;
create role still_qa_sandbox_writer;
create role still_qa_sandbox_owner;
create role still_analytics_eraser;
set session authorization postgres;
create schema private;
create schema still_lifecycle;
create schema supabase_migrations;
create table supabase_migrations.schema_migrations(version text);
insert into supabase_migrations.schema_migrations values ('0032');
create table private.pending_subscription_cancellations(immediate boolean);
create table private.cancellation_retry_target(singleton boolean);
create table private.cancellation_retry_nonce(singleton boolean);
alter table private.cancellation_retry_target enable row level security;
alter table private.cancellation_retry_nonce enable row level security;
create table still_lifecycle.cancellation_watch(singleton boolean);
create function public.consume_cancellation_retry(text) returns boolean language sql as 'select false';
revoke execute on function public.consume_cancellation_retry(text) from public;
create function public.rls_auto_enable() returns event_trigger language plpgsql security definer as $$${fixtureBody}$$;
revoke execute on function public.rls_auto_enable() from public;
reset session authorization;
create event trigger ensure_rls on ddl_command_end execute function public.rls_auto_enable();
set session authorization postgres;`;
const record = "insert into supabase_migrations.schema_migrations values ('0033');";
const expected = [];
function inspect(label, safe, gate = syntheticGate) {
  expected.push(label + (safe ? '|true|[]' : '|false|["relay_extra_access"]'));
  return `select '${label}|' || private.cancellation_retry_relay_isolated()::text || '|' || g.issues::text
    from (${gate.trim().slice(0, -1)}) g;`;
}
const sql = [
  bootstrap,
  migration.replace(/commit;\s*$/, ""),
  record,
  inspect("unchanged baseline", true, verifier),
  "grant execute on function public.rls_auto_enable() to public;",
  inspect("foreign body", false, verifier),
  "rollback;",
  "grant execute on function public.rls_auto_enable() to public;",
  synthetic,
  record,
  inspect("bound hook", true),
  `reset session authorization;
   set session authorization still_cancellation_relay;
   do $$begin
    if not has_function_privilege('public.rls_auto_enable()', 'execute') then raise exception 'fixture ACL absent'; end if;
    perform public.rls_auto_enable();
    raise exception 'event trigger was SQL callable';
   exception when feature_not_supported then null;
   end$$;
   reset session authorization;`,
];
for (const [label, change] of [
  ["disabled", "alter event trigger ensure_rls disable"],
  ["missing", "drop event trigger ensure_rls"],
  ["renamed", "alter event trigger ensure_rls rename to other_hook"],
  ["other owner", "alter function public.rls_auto_enable() owner to fixture_admin"],
  ["invoker", "alter function public.rls_auto_enable() security invoker"],
  ["different body", "create or replace function public.rls_auto_enable() returns event_trigger language plpgsql security definer as $$begin null; end$$"],
  ["direct grant", "grant execute on function public.rls_auto_enable() to still_cancellation_relay"],
  ["callable overload", "create function public.rls_auto_enable(int) returns int language sql as 'select 1'"],
  ["similar name", "create function public.rls_auto_enable_other() returns int language sql as 'select 1'"],
  ["same name callable", "drop event trigger ensure_rls; drop function public.rls_auto_enable(); create function public.rls_auto_enable() returns int language sql as 'select 1'"],
]) {
  sql.push("begin;", change + ";", "set session authorization postgres;", inspect(label, false), "rollback;");
}
sql.push("set session authorization postgres;", inspect("rollback", true));

const result = spawnSync("docker", ["run", "-i", "--rm", "--pull=never", "--network=none", "--memory=384m",
  "--cpus=1", "--user", "postgres", "--entrypoint", "sh", "postgres:17-alpine", "-ceu", `
    cat >/tmp/fixture.sql
    initdb -U fixture_admin --auth=trust --no-locale -D /tmp/pgdata >/dev/null
    pg_ctl -D /tmp/pgdata -l /tmp/postgres-log -o "-k /tmp -c listen_addresses= -c shared_buffers=16MB" -w start >/dev/null
    psql -h /tmp -U fixture_admin -d postgres -X -q -A -t -v ON_ERROR_STOP=1 -f /tmp/fixture.sql
  `], { encoding: "utf8", input: sql.join("\n") });
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr);
assert.deepEqual(result.stdout.trim().split("\n"), expected);
console.log(`Passed ${expected.length} migration and verifier catalog checks, plus direct SQL invocation refusal.`);
