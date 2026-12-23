-- Disposable rehearsal only. The transaction also exercises non-UTC reporting across DST.
begin;
set local time zone 'America/Los_Angeles';
truncate private.access_lifecycle_events,private.pending_subscription_cancellations;
update still_lifecycle.coverage set first_day=(now() at time zone 'UTC')::date;
-- An old receipt can be restored today. It cannot extend the reporting window.
insert into private.access_lifecycle_events values
 ('production',repeat('9',64),now()-interval '10 years','apple','lifetime','purchase');
insert into private.pending_subscription_cancellations(environment,subscription_id,immediate,created_at) values
 ('sandbox','sub_SandboxOverdue',true,now()-interval '48 hours'),
 ('production','sub_Fresh',true,now()-interval '23 hours'),
 ('production','sub_Exact',false,now()-interval '24 hours'),
 ('production','sub_Late',false,now()-interval '24 hours 1 second'),
 ('production','sub_Immediate',true,now()-interval '25 hours');
do $$
declare
 t timestamptz := date_trunc('day',now(),'UTC') - interval '960 hours' + interval '23 hours';
 d date := (t at time zone 'UTC')::date;
 customer uuid:=gen_random_uuid();
 reviewer uuid:=gen_random_uuid();
 before_delete jsonb;
begin
 if exists(select from still_lifecycle.daily where day < (now() at time zone 'UTC')::date)
    or (select count(*) from still_lifecycle.daily)<>3 then
  raise exception 'empty installation must not invent older zero days';
 end if;
 update still_lifecycle.coverage set first_day=d;
 insert into private.access_lifecycle_events values
  ('production',repeat('a',64),t,'still','trial','trial_started'),
  ('production',repeat('b',64),t,'still','trial','trial_started'),
  ('production',repeat('c',64),t,'still','trial','trial_started'),
  ('production',repeat('d',64),t,'still','trial','trial_started'),
  ('production',repeat('e',64),t,'still','trial','trial_started'),
  ('production',repeat('f',64),t,'still','trial','trial_started'),
  ('production',repeat('a',64),t+interval '288 hours','apple','yearly','trial_converted'),
  ('production',repeat('b',64),t+interval '719 hours 59 minutes 59 seconds','web','lifetime','trial_converted'),
  ('production',repeat('c',64),t+interval '720 hours','web','monthly','trial_converted'),
  ('production',repeat('d',64),t+interval '790 hours','apple','yearly','trial_converted'),
  ('production',repeat('e',64),t,'web','monthly','trial_converted'),
  ('production',repeat('0',64),t+interval '288 hours','apple','yearly','purchase'),
  ('production',repeat('1',64),t+interval '1 hour','web','monthly','purchase'),
  ('production',repeat('2',64),t+interval '1 hour','web','lifetime','purchase'),
  ('production',repeat('3',64),t+interval '1 hour','web','yearly','renewal'),
  ('production',repeat('4',64),t+interval '1 hour','web','monthly','billing_failure'),
  ('production',repeat('5',64),t+interval '1 hour','web','monthly','cancellation'),
  ('production',repeat('6',64),t+interval '1 hour','web','monthly','expiry'),
  ('production',repeat('7',64),t+interval '1 hour','web','lifetime','refund'),
  ('production',repeat('8',64),now()-interval '48 hours','still','trial','trial_started'),
  ('sandbox',repeat('8',64),t-interval '120 hours','still','trial','trial_started'),
  ('sandbox',repeat('8',64),t+interval '1 hour','apple','yearly','trial_converted'),
  ('sandbox',repeat('b',64),t+interval '1 hour','web','monthly','purchase');
 if not exists(select from still_lifecycle.daily where day=d and channel='still' and trials_started=6)
   or not exists(select from still_lifecycle.daily where day=d+1 and channel='web' and purchases_monthly=1
    and purchases_lifetime=1 and purchases_yearly=0 and renewals=1 and billing_failures=1 and cancellations=1 and expiries=1 and refunds=1)
   or not exists(select from still_lifecycle.daily where day=d+12 and channel='apple' and trials_converted=1 and purchases_yearly=1)
   or not exists(select from still_lifecycle.daily where day=d+30 and channel='still' and trials_ended_unconverted=3)
   or not exists(select from still_lifecycle.daily where day=d+30 and channel='web' and trials_converted_late=1 and trials_converted=1)
   or (select count(*) from still_lifecycle.daily where day=d+4 and trials_started+trials_converted+trials_ended_unconverted+
     trials_converted_late+purchases_monthly+purchases_yearly+purchases_lifetime+renewals+expiries+cancellations+billing_failures+refunds=0)<>3
   or (select min(day) from still_lifecycle.daily)<>d or (select count(*) from still_lifecycle.daily)<>123 then
  raise exception 'daily lifecycle counts, sandbox separation or UTC day spine incorrect';
 end if;
 if not exists(select from still_lifecycle.trial_cohorts where start_day=d and cohort_complete and trials_started=6 and trials_active=0
    and trials_ended_unconverted=3 and trials_converted=3 and converted_monthly=1 and converted_yearly=1 and converted_lifetime=1
    and trials_converted_late=2 and late_monthly=1 and late_yearly=1 and late_lifetime=0)
   or not exists(select from still_lifecycle.trial_cohorts where start_day=d+38 and not cohort_complete and trials_active=1
    and trials_started=1 and trials_ended_unconverted=0 and trials_converted=0)
   or not exists(select from still_lifecycle.trial_cohorts where start_day=d+9 and cohort_complete and trials_started=0)
   or exists(select from still_lifecycle.trial_cohorts where start_day=d+10 and cohort_complete) then
  raise exception 'trial attribution, exact deadline or cohort maturity incorrect';
 end if;

 -- Prove the source omits review trials and retains genuine totals after deletion.
 insert into auth.users(id,email,email_confirmed_at) values
  (customer,'daily-customer@example.invalid',now()),(reviewer,'daily-reviewer@example.invalid',now());
 insert into private.review_trial_subjects values(reviewer);
 perform private.start_account_trial_core(reviewer,'production');
 perform private.start_account_trial_core(customer,'production');
 if (select sum(trials_started) from still_lifecycle.daily)<>8 then raise exception 'review trial entered counts'; end if;
 select jsonb_agg(to_jsonb(v) order by day,channel) into before_delete from still_lifecycle.daily v;
 delete from auth.users where id in (customer,reviewer);
 if (select jsonb_agg(to_jsonb(v) order by day,channel) from still_lifecycle.daily v) is distinct from before_delete
  then raise exception 'deletion changed totals'; end if;
end;
$$;
set local role still_lifecycle_reader;
do $$
begin
 if (select overdue from still_lifecycle.cancellation_watch) is distinct from 2::bigint then
  raise exception 'only production cancellations strictly over a day old must alarm';
 end if;
 perform * from still_lifecycle.daily;
 perform * from still_lifecycle.trial_cohorts;
 begin
  perform * from private.access_lifecycle_events;
  raise exception 'reader reached source';
 exception when insufficient_privilege then null;
 end;
 begin
  delete from still_lifecycle.coverage;
  raise exception 'reader changed coverage';
 exception when insufficient_privilege then null;
 end;
 if has_table_privilege(current_user,'still_lifecycle.daily','INSERT,UPDATE,DELETE')
   or has_table_privilege(current_user,'still_lifecycle.trial_cohorts','INSERT,UPDATE,DELETE') then
  raise exception 'reader can write';
 end if;
end;
$$;
rollback;
