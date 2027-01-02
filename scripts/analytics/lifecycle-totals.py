r"""Publish closed UTC days and refresh trial cohorts. No account inputs.

Provision once after migration 0032 verifies. In a private, TLS-verified psql
session as the migration owner, use a new password from the secret manager.

    SET password_encryption = 'scram-sha-256';
    \password still_lifecycle_reporter
    ALTER ROLE still_lifecycle_reporter LOGIN;

Store the URL as STILL_LIFECYCLE_READONLY_DB_URL in the main-only posthog-config
environment using the GitHub secret form. Use the production session pooler on
port 5432, database postgres, username still_lifecycle_reporter.<project-ref>
and percent-encode the password. Never pass the URL on the command line.
The environment also needs vars.SUPABASE_PRODUCTION_PROJECT_REF, the existing
vars.VITE_POSTHOG_KEY and the Query Read secret POSTHOG_AGENT_KEY for 624923.
Run the manual workflow with apply disabled after the first covered day closes.
To disable new logins and remove the password, run the following in psql.

    ALTER ROLE still_lifecycle_reporter NOLOGIN PASSWORD NULL;

The daily job repairs missed days and late provider corrections. For charts,
group by aggregate UUID and use argMax(property, created_at) before summing.
PostHog merges replacement events asynchronously.
"""
import hashlib
import http.client
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import uuid
from datetime import date, datetime, timedelta, timezone
from urllib.parse import unquote, urlsplit

QUERY = "https://us.posthog.com/api/projects/624923/query/"
CAPTURE = "https://us.i.posthog.com/i/v1/analytics/events"
AGGREGATE = "still-lifecycle-aggregate"
DAILY = ("trials_started", "trials_ended_unconverted", "trials_converted", "trials_converted_late",
         "purchases_monthly", "purchases_yearly", "purchases_lifetime", "renewals", "cancellations",
         "expiries", "billing_failures", "refunds")
COHORT = ("trials_started", "trials_active", "trials_ended_unconverted", "trials_converted",
          "converted_monthly", "converted_yearly", "converted_lifetime", "trials_converted_late",
          "late_monthly", "late_yearly", "late_lifetime")
# Only the named columns cross the database boundary, even after a schema change.
TOTALS = f"""
with target as (select (now() at time zone 'UTC')::date-1 as day),
daily as (select day,channel,{','.join(DAILY)} from still_lifecycle.daily where day<=(select day from target)),
cohorts as (select start_day,cohort_complete,{','.join(COHORT)} from still_lifecycle.trial_cohorts
 where start_day<=(select day from target))
select json_build_object('daily',(select json_agg(daily order by day,channel) from daily),
 'cohorts',(select json_agg(cohorts order by start_day) from cohorts));
"""
WATCH = "select json_build_object('overdue',overdue) from still_lifecycle.cancellation_watch;"


def require(condition):
    if not condition:
        raise ValueError("Invalid lifecycle contract")


def read_database(env, watch, run=subprocess.run):
    ref = env["SUPABASE_PRODUCTION_PROJECT_REF"]
    url = urlsplit(env["STILL_LIFECYCLE_READONLY_DB_URL"])
    require(re.fullmatch("[a-z0-9]{20}", ref) and url.scheme in ("postgres", "postgresql")
            and url.password and url.path == "/postgres" and not url.query and not url.fragment
            and url.port in (None, 5432) and url.hostname)
    user = "still_lifecycle_reporter"
    direct = url.hostname == f"db.{ref}.supabase.co" and url.username == user
    pooled = re.fullmatch(r"aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com", url.hostname) and url.username == f"{user}.{ref}"
    require(direct or pooled)
    # No URI in argv and no ambient PGOPTIONS, PostHog credentials, or GitHub token.
    pg = {"PGHOST": url.hostname, "PGPORT": "5432", "PGUSER": url.username, "PGPASSWORD": unquote(url.password),
          "PGDATABASE": "postgres", "PGCONNECT_TIMEOUT": "10", "PGSSLMODE": "verify-full",
          "PGSSLROOTCERT": str(Path(__file__).resolve().parents[1] / "backend/certs/supabase-root-2021.crt"),
          "PATH": os.defpath}
    query = "begin read only; set local role still_lifecycle_reader; set local search_path=pg_catalog;\n"
    query += (WATCH if watch else TOTALS) + "\nrollback;\n"
    response = run(["psql", "-XqAtw", "--set=ON_ERROR_STOP=1"], input=query, env=pg, text=True,
                   capture_output=True, timeout=40, check=True)
    return json.loads(response.stdout)


def count(value):
    return type(value) is int and 0 <= value <= 9_007_199_254_740_991


def cancellation_status(row):
    require(isinstance(row, dict) and set(row) == {"overdue"} and count(row["overdue"]))
    return "alarm" if row["overdue"] else "clear"


def event(name, day, values, channel=""):
    # PostHog merges on UUID + name + distinct ID + UTC day. Keep all four stable
    # for retries and corrections. See https://posthog.com/docs/data/events#event-deduplication
    revision = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
    key = uuid.uuid5(uuid.NAMESPACE_URL, f"https://stillapp.fit/analytics/{name}/{day}/{channel}")
    return {"event": name, "uuid": str(key), "distinct_id": AGGREGATE, "timestamp": f"{day}T00:00:00.000Z",
            "options": {"process_person_profile": False, "disable_skew_correction": True},
            "properties": {**values, "$geoip_disable": True, "aggregate_revision": revision}}


def events(data, day):
    require(isinstance(data, dict) and set(data) == {"daily", "cohorts"})
    daily, cohorts = data["daily"], data["cohorts"]
    require(isinstance(daily, list) and isinstance(cohorts, list) and cohorts and len(daily) == 3 * len(cohorts))
    result = []
    remaining = {((day - timedelta(days=i)).isoformat(), channel)
                 for i in range(len(cohorts)) for channel in ("still", "apple", "web")}
    still_days = {}
    for row in daily:
        require(isinstance(row, dict) and set(row) == {"day", "channel", *DAILY}
                and (row["day"], row["channel"]) in remaining
                and all(count(row[key]) for key in DAILY))
        remaining.remove((row["day"], row["channel"]))
        if row["channel"] == "still":
            still_days[row["day"]] = row
        else:
            require(row["trials_started"] == row["trials_ended_unconverted"] == 0)
        result.append(event("still_lifecycle_daily", row["day"], row, row["channel"]))
    # These are current cohorts by start day, not frozen snapshots. Re-read old
    # cohorts so a late purchase updates the same row without restating its deadline.
    for offset, row in enumerate(reversed(cohorts)):
        start = day - timedelta(days=offset)
        require(isinstance(row, dict) and set(row) == {"start_day", "cohort_complete", *COHORT}
                and row["start_day"] == start.isoformat() and row["cohort_complete"] is (offset >= 30)
                and all(count(row[key]) for key in COHORT))
        require(row["trials_started"] == row["trials_converted"] + row["trials_active"] + row["trials_ended_unconverted"]
                and row["trials_converted"] == sum(row["converted_" + term] for term in ("monthly", "yearly", "lifetime"))
                and row["trials_converted_late"] == sum(row["late_" + term] for term in ("monthly", "yearly", "lifetime"))
                and row["trials_converted_late"] <= row["trials_ended_unconverted"]
                and not (row["cohort_complete"] and row["trials_active"]))
        # The same ledger snapshot supplies both views. Only reconcile closed
        # days. Today's purchases can already appear in earlier cohorts.
        require(still_days[row["start_day"]]["trials_started"] == row["trials_started"])
        if row["cohort_complete"]:
            end_day = (start + timedelta(days=30)).isoformat()
            require(still_days[end_day]["trials_ended_unconverted"] == row["trials_ended_unconverted"])
        result.append(event("still_trial_cohort", start, row))
    return result


def post(url, key, body):
    require(url in (QUERY, CAPTURE))
    target = urlsplit(url)
    client = http.client.HTTPSConnection(target.hostname, timeout=30)
    try:
        client.request("POST", target.path, json.dumps(body).encode(), headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json",
            "User-Agent": "still-lifecycle/1.0", "PostHog-Sdk-Info": "still-lifecycle/1.0",
        })
        response = client.getresponse()
        require(response.status == 200)
        raw = response.read(512_001)
        require(len(raw) <= 512_000)
        return json.loads(raw)
    finally:
        client.close()


def publish(rows, env, send=post):
    agent, token = env["POSTHOG_AGENT_KEY"], env["POSTHOG_PROJECT_KEY"]
    require(re.fullmatch("phx_[a-zA-Z0-9_-]+", agent) and re.fullmatch("phc_[a-zA-Z0-9_-]+", token))
    rows = sorted(rows, key=lambda row: row["timestamp"])
    for i in range(0, len(rows), 100):
        page = rows[i:i+100]
        start = date.fromisoformat(page[0]["timestamp"][:10])
        end = date.fromisoformat(page[-1]["timestamp"][:10]) + timedelta(days=1)
        keys = {row["uuid"] for row in page}
        # IDs here are generated from aggregate names and UTC dates only.
        ids = ",".join(f"'{uuid.UUID(key)}'" for key in sorted(keys))
        query = f"""SELECT toString(uuid), argMax(properties.aggregate_revision, created_at)
FROM events WHERE event IN ('still_lifecycle_daily','still_trial_cohort')
AND timestamp >= toDateTime('{start} 00:00:00', 'UTC') AND timestamp < toDateTime('{end} 00:00:00', 'UTC')
AND distinct_id = '{AGGREGATE}' AND toString(uuid) IN ({ids}) GROUP BY uuid LIMIT 100"""
        lookup = send(QUERY, agent, {"query": {"kind": "HogQLQuery", "query": query},
                                     "refresh": "force_blocking"})
        # A partial lookup cannot establish that any revision is missing.
        require(isinstance(lookup, dict) and not lookup.get("error") and not lookup.get("warnings")
                and not lookup.get("hasMore") and not lookup.get("has_more"))
        status = lookup.get("query_status")
        require(status is None or (isinstance(status, dict) and not status.get("error")
                                   and status.get("complete") is True))
        previous = lookup.get("results")
        require(isinstance(previous, list) and all(isinstance(item, list) and len(item) == 2
                and item[0] in keys and isinstance(item[1], str) for item in previous))
        seen = dict(previous)
        require(len(seen) == len(previous))
        changed = [row for row in page if seen.get(row["uuid"]) != row["properties"]["aggregate_revision"]]
        if not changed:
            continue
        response = send(CAPTURE, token, {"batch": changed, "created_at": datetime.now(timezone.utc).isoformat()})
        results = response.get("results")
        require(isinstance(results, dict) and set(results) == {row["uuid"] for row in changed}
                and all(isinstance(outcome, dict) and outcome.get("result") == "ok" for outcome in results.values()))


def main(args, now=None):
    if args not in (["plan"], ["apply"], ["watch"]):
        return 2
    try:
        today = (now or datetime.now(timezone.utc)).date()
        data = read_database(os.environ, args == ["watch"])
        if args == ["watch"]:
            print(cancellation_status(data))
            return 0
        rows = events(data, today - timedelta(days=1))
    except Exception:
        print("Lifecycle source unavailable, incomplete or invalid.", file=sys.stderr)
        return 1
    if args == ["apply"]:
        try:
            publish(rows, os.environ)
        except Exception:
            print("Lifecycle publication could not be confirmed.", file=sys.stderr)
            return 1
        print("Lifecycle publication confirmed.")
    else:
        print("Lifecycle report validated. No analytics changes.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
