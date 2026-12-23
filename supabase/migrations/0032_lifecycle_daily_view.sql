-- A protected runner can reuse its migration connection inside BEGIN READ ONLY,
-- SET LOCAL ROLE still_lifecycle_reader, then read daily or trial_cohorts.
-- The reporting role cannot sign in, assume another role or read source rows.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog,pg_temp;
do $$
begin
 if current_user<>'postgres' or session_user<>'postgres'
  or not exists(select from pg_roles where rolname=current_user and not rolsuper and rolcreaterole)
  or current_setting('server_version_num')::int<170000 or to_regclass('private.access_lifecycle_events') is null then
  raise exception 'ordinary PostgreSQL 17 migration operator and 0031 ledger required';
 end if;
 if not exists(select from pg_roles where rolname='still_lifecycle_reader') then
  create role still_lifecycle_reader nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
 end if;
 -- The operator sets a password and enables this login separately. It inherits nothing.
 if not exists(select from pg_roles where rolname='still_lifecycle_reporter') then
  create role still_lifecycle_reporter nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2;
 end if;
 if exists(select from pg_roles r where rolname='still_lifecycle_reporter' and
    (rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls
     or exists(select from pg_auth_members m where
      (m.member=r.oid and (m.roleid<>'still_lifecycle_reader'::regrole or m.inherit_option or m.admin_option))
      or (m.roleid=r.oid and m.member<>'postgres'::regrole))))
   or exists(select from pg_roles r where rolname='still_lifecycle_reader' and
    (rolcanlogin or rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls
     or exists(select from pg_auth_members m where m.member=r.oid or (m.roleid=r.oid and (m.member not in ('postgres'::regrole,'still_lifecycle_reporter'::regrole) or m.inherit_option)))))
   or exists(select from pg_namespace where nspname='still_lifecycle' and nspowner<>'postgres'::regrole) then
  raise exception 'reporting authority is not isolated' using errcode='42501';
 end if;
end;
$$;
grant still_lifecycle_reader to postgres,still_lifecycle_reporter with inherit false, set true;
alter role still_lifecycle_reporter set default_transaction_read_only=on;
alter role still_lifecycle_reporter set statement_timeout='15s';
alter role still_lifecycle_reporter set lock_timeout='1s';
create schema if not exists still_lifecycle authorization postgres;
revoke all on schema still_lifecycle from public,anon,authenticated,service_role,still_lifecycle_reader;
grant usage on schema still_lifecycle to still_lifecycle_reader;

-- Persist the beginning of coverage even when there was no paid activity. Days before
-- collection began must stay missing. Reapplying the migration cannot move this boundary.
create table if not exists still_lifecycle.coverage(
 singleton boolean primary key default true check(singleton),
 first_day date not null check(isfinite(first_day))
);
alter table still_lifecycle.coverage enable row level security;
insert into still_lifecycle.coverage(first_day) values((now() at time zone 'UTC')::date) on conflict do nothing;

create or replace view still_lifecycle.calendar with (security_barrier=true) as
select c.first_day+n as day from still_lifecycle.coverage c
 cross join lateral generate_series(0,(now() at time zone 'UTC')::date-c.first_day) n;

-- Match only the random trial event key within production. The producer excludes review
-- subjects before recording a start. The key never appears in any view's output.
create or replace view still_lifecycle.trial_windows with (security_barrier=true) as
select s.occurred_at as started_at, s.occurred_at + interval '720 hours' as ends_at,
 c.occurred_at as converted_at, c.channel, c.term
from private.access_lifecycle_events s left join private.access_lifecycle_events c
 on c.environment=s.environment and c.event_key=s.event_key and c.kind='trial_converted'
 and c.occurred_at>=s.occurred_at
where s.environment='production' and s.kind='trial_started';

-- Trial starts and ends belong to Still. Purchases and conversions belong to the store
-- that billed. The three channels are mutually exclusive for each individual event.
create or replace view still_lifecycle.daily with (security_barrier=true) as
with events as (
 select (occurred_at at time zone 'UTC')::date as day, channel, term, kind
 from private.access_lifecycle_events where environment='production' and kind<>'trial_converted'
 union all
 select (converted_at at time zone 'UTC')::date, channel, term,
  case when converted_at<ends_at then 'trial_converted' else 'trial_converted_late' end
 from still_lifecycle.trial_windows where converted_at is not null
 union all
 select (ends_at at time zone 'UTC')::date, 'still','trial','trial_ended_unconverted'
 from still_lifecycle.trial_windows where ends_at<=now() and (converted_at is null or converted_at>=ends_at)
)
select d.day,c.channel,
 count(*) filter(where e.kind='trial_started') as trials_started,
 count(*) filter(where e.kind='trial_ended_unconverted') as trials_ended_unconverted,
 count(*) filter(where e.kind='trial_converted') as trials_converted,
 count(*) filter(where e.kind='trial_converted_late') as trials_converted_late,
 count(*) filter(where e.kind='purchase' and e.term='monthly') as purchases_monthly,
 count(*) filter(where e.kind='purchase' and e.term='yearly') as purchases_yearly,
 count(*) filter(where e.kind='purchase' and e.term='lifetime') as purchases_lifetime,
 count(*) filter(where e.kind='renewal') as renewals,
 count(*) filter(where e.kind='cancellation') as cancellations,
 count(*) filter(where e.kind='expiry') as expiries,
 count(*) filter(where e.kind='billing_failure') as billing_failures,
 count(*) filter(where e.kind='refund') as refunds
from still_lifecycle.calendar d cross join (values ('still'),('apple'),('web')) c(channel)
left join events e on e.day=d.day and e.channel=c.channel
group by d.day,c.channel;

-- A start day matures after its last possible start has had the full 720 hours.
-- Late buyers remain in the population that finished without a purchase. They do
-- not rewrite the trial conversion rate, even when an account later disappears.
create or replace view still_lifecycle.trial_cohorts with (security_barrier=true) as
with trials as (
 select (started_at at time zone 'UTC')::date as start_day,term,ends_at,
   converted_at<ends_at as converted, converted_at>=ends_at as late
 from still_lifecycle.trial_windows
)
select d.day as start_day, d.day+31<=(now() at time zone 'UTC')::date as cohort_complete,
 count(t.start_day) as trials_started,
 count(*) filter(where t.ends_at>now() and t.converted is not true) as trials_active,
 count(*) filter(where t.ends_at<=now() and t.converted is not true) as trials_ended_unconverted,
 count(*) filter(where t.converted) as trials_converted,
 count(*) filter(where t.converted and t.term='monthly') as converted_monthly,
 count(*) filter(where t.converted and t.term='yearly') as converted_yearly,
 count(*) filter(where t.converted and t.term='lifetime') as converted_lifetime,
 count(*) filter(where t.late) as trials_converted_late,
 count(*) filter(where t.late and t.term='monthly') as late_monthly,
 count(*) filter(where t.late and t.term='yearly') as late_yearly,
 count(*) filter(where t.late and t.term='lifetime') as late_lifetime
from still_lifecycle.calendar d left join trials t on t.start_day=d.day
group by d.day;

-- The watch needs one condition across the whole production queue. Never expose
-- payment identifiers, per-row ages, or the size of the sandbox queue.
create or replace view still_lifecycle.cancellation_watch with (security_barrier=true) as
select count(*) as overdue from private.pending_subscription_cancellations
where environment='production' and created_at<now()-interval '24 hours';

revoke all on all tables in schema still_lifecycle from public,anon,authenticated,service_role,still_lifecycle_reader;
grant select on still_lifecycle.daily,still_lifecycle.trial_cohorts,still_lifecycle.cancellation_watch to still_lifecycle_reader;

-- Refuse unexpected objects, widened privileges or pre-existing base table grants.
do $$
declare
 reader oid:='still_lifecycle_reader'::regrole;
begin
 if (select count(*) from pg_class where relnamespace='still_lifecycle'::regnamespace and relkind<>'i')<>6
   or exists(select from pg_class c where c.relnamespace='still_lifecycle'::regnamespace and
      (c.relowner<>'postgres'::regrole or (c.relkind='v' and c.reloptions is distinct from array['security_barrier=true'])))
   or exists(select from pg_class c cross join lateral aclexplode(c.relacl) a
      where c.relnamespace='still_lifecycle'::regnamespace and a.grantee<>c.relowner and
       (a.grantee<>reader or a.privilege_type<>'SELECT' or a.is_grantable or c.relname not in ('daily','trial_cohorts','cancellation_watch')))
   or exists(select from pg_class c join pg_attribute t on t.attrelid=c.oid
      where c.relnamespace='still_lifecycle'::regnamespace and t.attacl is not null)
   or exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('private','public','auth','storage','supabase_migrations','still_lifecycle')
       and c.relkind in ('r','v','p','m','f') and
       (has_table_privilege(reader,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        or has_any_column_privilege(reader,c.oid,'INSERT,UPDATE,REFERENCES')
        or ((n.nspname<>'still_lifecycle' or c.relname not in ('daily','trial_cohorts','cancellation_watch'))
         and has_any_column_privilege(reader,c.oid,'SELECT')))) then
  raise exception 'reporting privileges exceed aggregate SELECT' using errcode='42501';
 end if;
 if exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('private','public','auth','storage','supabase_migrations','still_lifecycle')
     and c.relkind in ('r','v','p','m','f') and
     (has_table_privilege('still_lifecycle_reporter',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
      or has_any_column_privilege('still_lifecycle_reporter',c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) then
  raise exception 'reporting login has direct grants' using errcode='42501';
 end if;
end;
$$;
commit;
