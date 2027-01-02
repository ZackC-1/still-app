-- Disposable, isolated PostgreSQL runner only. No real target or outbound request.
begin;
set local time zone 'America/Los_Angeles';
truncate private.pending_subscription_cancellations;
do $$
declare
 ref text := repeat('r',20);
 same_job bigint;
 was_refused boolean;
begin
 if exists(select from pg_roles where rolname='still_cancellation_relay' and rolcanlogin)
  or exists(select from private.cancellation_retry_relay)
  or exists(select from private.cancellation_retry_target)
  or exists(select from private.cancellation_retry_nonce)
  or private.cancellation_retry_relay_status(ref)<>'ready'
  or private.cancellation_retry_relay_status('invalid')<>'target-mismatch'
  or private.authorize_cancellation_retry() then raise exception 'relay was not installed inert'; end if;

 insert into private.cancellation_retry_target values(true,ref);
 if private.cancellation_retry_relay_status(ref)<>'legacy-bound' then raise exception 'accepted legacy target'; end if;
 was_refused:=false;
 begin perform private.activate_cancellation_retry_relay(ref);
 exception when raise_exception then was_refused:=true; end;
 if not was_refused then raise exception 'bound both transports'; end if;
 delete from private.cancellation_retry_target;

 -- Never adopt or overwrite a foreign schedule, even under the reviewed name.
 same_job:=cron.schedule('still-retry-web-cancellations','*/15 * * * *','select false');
 if private.cancellation_retry_relay_status(ref)<>'schedule-mismatch' then raise exception 'adopted prior job'; end if;
 was_refused:=false;
 begin perform private.activate_cancellation_retry_relay(ref);
 exception when raise_exception then was_refused:=true; end;
 if not was_refused or not exists(select from cron.job where jobid=same_job and command='select false')
  then raise exception 'overwrote prior job'; end if;
 perform cron.unschedule(same_job);

 perform private.activate_cancellation_retry_relay(ref);
 select job_id into strict same_job from private.cancellation_retry_relay;
 perform private.activate_cancellation_retry_relay(ref);
 if private.cancellation_retry_relay_active(ref) is not true
  or private.cancellation_retry_relay_status(repeat('s',20))<>'target-mismatch'
  or not exists(select from cron.job where jobid=same_job and active and username='postgres'
     and database=current_database() and schedule='*/15 * * * *'
     and command='select private.authorize_cancellation_retry()')
  or private.authorize_cancellation_retry() then raise exception 'invalid binding or authorization without work'; end if;
 was_refused:=false;
 begin perform private.activate_cancellation_retry_relay(repeat('s',20));
 exception when raise_exception then was_refused:=true; end;
 if not was_refused then raise exception 'allowed rebinding'; end if;

 insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
  values ('sandbox','sub_FixtureOnly',true);
 update private.cancellation_retry_relay set database_owner=0;
 if private.cancellation_retry_relay_status(ref)<>'target-mismatch' or private.authorize_cancellation_retry()
  then raise exception 'allowed database owner drift'; end if;
 update private.cancellation_retry_relay set database_owner=(select datdba from pg_database where datname=current_database());
 perform cron.unschedule(same_job);
 perform cron.schedule('still-retry-web-cancellations','*/15 * * * *','select private.authorize_cancellation_retry()');
 if private.cancellation_retry_relay_status(ref)<>'schedule-mismatch' or private.authorize_cancellation_retry()
  then raise exception 'accepted replacement job'; end if;
 if exists(select from private.cancellation_retry_nonce) then raise exception 'nonce created outside relay'; end if;
end $$;
rollback;
