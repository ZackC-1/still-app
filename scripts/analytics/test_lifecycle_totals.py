"""No production connections. Every captured payload and database answer is synthetic."""
import contextlib
import importlib.util
import io
import json
import os
import hashlib
import ssl
from datetime import date, datetime, timedelta, timezone
from functools import partial
from pathlib import Path
from unittest import TestCase, mock

SPEC = importlib.util.spec_from_file_location("lifecycle", Path(__file__).with_name("lifecycle-totals.py"))
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)
DAY = date(2026, 12, 21)
REF = "a" * 20
ENV = {
    "SUPABASE_PRODUCTION_PROJECT_REF": REF,
    "STILL_LIFECYCLE_READONLY_DB_URL": f"postgres://still_lifecycle_reporter.{REF}:synthetic@aws-0-us-west-2.pooler.supabase.com:5432/postgres",
    "POSTHOG_AGENT_KEY": "phx_synthetic",
    "POSTHOG_PROJECT_KEY": "phc_synthetic",
}


def totals(days=1):
    daily = [dict.fromkeys(m.DAILY, 0) | {"day": DAY.isoformat(), "channel": c} for c in ("web", "apple", "still")]
    cohorts = [dict.fromkeys(m.COHORT, 0) | {"start_day": DAY.isoformat(), "cohort_complete": False}]
    return {
        "daily": [dict(row, day=(DAY - timedelta(days=i)).isoformat()) for i in reversed(range(days)) for row in daily],
        "cohorts": [dict(cohorts[0], start_day=(DAY - timedelta(days=i)).isoformat(), cohort_complete=i >= 30)
                    for i in reversed(range(days))],
    }


def daily_row(data, days_ago, channel="still"):
    day = (DAY - timedelta(days=days_ago)).isoformat()
    return next(row for row in data["daily"] if row["day"] == day and row["channel"] == channel)


class ImportTests(TestCase):
    def test_closed_days_recover_gaps_and_late_buyers_update_their_original_cohort(self):
        data = totals(31)
        cohort = data["cohorts"][0]
        cohort.update(trials_started=1, trials_ended_unconverted=1)
        daily_row(data, 30).update(trials_started=1)
        daily_row(data, 0).update(trials_ended_unconverted=1)
        first = m.events(data, DAY)
        self.assertEqual(len(first), 31 * 4)
        cohort.update(trials_converted_late=1, late_lifetime=1)
        corrected = m.events(data, DAY)
        self.assertEqual([e["uuid"] for e in first], [e["uuid"] for e in corrected])
        changes = [(x,y) for x,y in zip(first, corrected) if x != y]
        self.assertEqual(len(changes), 1)
        old, new = changes[0]
        self.assertEqual(old["timestamp"], new["timestamp"])
        self.assertEqual(old["event"], "still_trial_cohort")
        self.assertEqual(new["properties"]["trials_ended_unconverted"], 1)
        for key in ["daily", "cohorts"]:
            broken = totals(31)
            del broken[key][5]
            with self.assertRaises(ValueError):
                m.events(broken, DAY)

    def test_inconsistent_trial_counts_block_publication_before_the_first_page(self):
        # Both views can balance internally and still disagree on the day or channel.
        for channel, field in [("still", "trials_started"), ("still", "trials_ended_unconverted"),
                               ("apple", "trials_started"), ("web", "trials_ended_unconverted")]:
            with self.subTest(channel=channel, field=field):
                data = totals(31)
                days_ago = 30 if field == "trials_started" else 0
                daily_row(data, days_ago, channel)[field] = 1
                with mock.patch.object(m, "read_database", return_value=data), \
                        mock.patch.object(m, "publish") as publish, contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(m.main(["apply"], datetime(2026, 12, 22, tzinfo=timezone.utc)), 1)
                    publish.assert_not_called()

    def test_partial_capture_replays_only_missing_aggregates_through_the_importer(self):
        # A trial may convert today before today's daily totals are closed. No device
        # event or consent record is needed to include that purchase in its cohort.
        data = totals()
        daily_row(data, 0).update(trials_started=2)
        data["cohorts"][0].update(trials_started=2, trials_active=1, trials_converted=1, converted_yearly=1)
        db = mock.Mock(return_value=mock.Mock(stdout=json.dumps(data)))
        stored, batches = {}, []

        def reply():
            _, path, raw = client.request.call_args.args
            body = json.loads(raw)
            if path == m.urlsplit(m.QUERY).path:
                result = [[uid, row["properties"]["aggregate_revision"]] for uid, row in stored.items()]
            else:
                self.assertEqual(path, m.urlsplit(m.CAPTURE).path)
                batch = body["batch"]
                batches.append(batch)
                if len(batches) == 1:
                    stored[batch[0]["uuid"]] = batch[0]
                    raise TimeoutError("synthetic lost response")
                stored.update((row["uuid"], row) for row in batch)
                result = {row["uuid"]: {"result": "ok"} for row in batch}
            return mock.Mock(status=200, read=mock.Mock(return_value=json.dumps({"results": result}).encode()))

        now = datetime(2026, 12, 22, tzinfo=timezone.utc)
        output = io.StringIO()
        with mock.patch.dict(os.environ, ENV, clear=True), contextlib.redirect_stdout(output), \
                contextlib.redirect_stderr(output), mock.patch.object(m.http.client, "HTTPSConnection") as connect, \
                mock.patch.object(m, "read_database", partial(m.read_database, run=db)):
            client = connect.return_value
            client.getresponse.side_effect = reply
            self.assertEqual(m.main(["apply"], now), 1)
            self.assertEqual(m.main(["apply"], now), 0)
            self.assertEqual(m.main(["apply"], now), 0)
        self.assertEqual([len(batch) for batch in batches], [4, 3])
        self.assertEqual(len(stored), 4)
        self.assertNotIn(batches[0][0]["uuid"], {e["uuid"] for e in batches[1]})
        cohort = next(row for row in stored.values() if row["event"] == "still_trial_cohort")
        self.assertEqual(cohort["properties"]["converted_yearly"], 1)
        self.assertEqual(cohort["properties"]["trials_active"], 1)
        self.assertNotRegex(output.getvalue(), "synthetic|trials_started|converted_yearly")

    def test_zeros_are_real_and_missing_duplicate_or_extra_person_fields_are_rejected(self):
        self.assertEqual(len(m.events(totals(), DAY)), 4)
        for change in (lambda d: d["daily"].pop(), lambda d: d["cohorts"].clear(),
                       lambda d: d["daily"].append(d["daily"][0]),
                       lambda d: d["daily"][0].update(channel="unknown"),
                       lambda d: d["daily"][0].update(purchases_yearly=-1),
                       lambda d: d["daily"][0].update(trials_started=True),
                       lambda d: d["cohorts"][0].update(cohort_complete=True),
                       lambda d: d["cohorts"][0].update(holder="private"),
                       lambda d: d["daily"][0].update(day="2026-12-20")):
            data = totals()
            change(data)
            with self.assertRaises(ValueError):
                m.events(data, DAY)

    def test_rerun_skips_unchanged_events_and_upserts_a_correction_with_the_same_identity(self):
        captured, existing = [], {}
        def send(url, key, body):
            if url == m.QUERY:
                self.assertEqual(key, ENV["POSTHOG_AGENT_KEY"])
                return {"results": [list(row) for row in existing.items()]}
            self.assertEqual(url, m.CAPTURE)
            self.assertEqual(key, ENV["POSTHOG_PROJECT_KEY"])
            for event in body["batch"]:
                self.assertFalse(event["options"]["process_person_profile"])
                self.assertTrue(event["properties"]["$geoip_disable"])
                existing[event["uuid"]] = event["properties"]["aggregate_revision"]
                captured.append(event)
            return {"results": {event["uuid"]: {"result": "ok"} for event in body["batch"]}}
        data = totals()
        for _ in range(2):
            m.publish(m.events(data, DAY), ENV, send)
        self.assertEqual(len(captured), 4)
        data["daily"][0]["renewals"] = 8
        m.publish(m.events(data, DAY), ENV, send)
        self.assertEqual(len(captured), 5)
        original = next(e for e in captured[:-1] if e["properties"].get("channel") == "web")
        for key in ("uuid", "timestamp", "distinct_id", "event"):
            self.assertEqual(captured[-1][key], original[key])
        self.assertEqual(captured[-1]["properties"]["renewals"], 8)

    def test_mature_cohort_keeps_early_and_late_conversion_separate_across_paginated_replays(self):
        data = totals(31)
        # Mirror the holder-free six starts in the 0032 view test: three in-window buyers,
        # two late buyers and one who never bought. No personal data reaches the importer.
        first_day = data["cohorts"][0]["start_day"]
        data["cohorts"][0].update(trials_started=6, trials_converted=3, trials_ended_unconverted=3,
                                  converted_monthly=1, converted_yearly=1, converted_lifetime=1,
                                  trials_converted_late=1, late_monthly=1)
        for row in data["daily"]:
            if row["day"] == first_day:
                if row["channel"] == "still":
                    row.update(trials_started=6)
                elif row["channel"] == "apple":
                    row.update(trials_converted=1, purchases_yearly=1)
                else:
                    row.update(trials_converted=2, purchases_lifetime=1, purchases_monthly=1)
            if row["day"] == DAY.isoformat():
                if row["channel"] == "still":
                    row.update(trials_ended_unconverted=3)
                elif row["channel"] == "web":
                    row.update(trials_converted_late=1, purchases_monthly=1)

        published, captures = {}, []
        def send(url, key, body):
            if url == m.QUERY:
                sql = body["query"]["query"]
                return {"results": [[uid, revision] for uid, revision in reversed(list(published.items())) if uid in sql]}
            self.assertEqual(url, m.CAPTURE)
            captures.append(body["batch"])
            for event in body["batch"]:
                self.assertEqual(event["distinct_id"], m.AGGREGATE)
                self.assertFalse(event["options"]["process_person_profile"])
                published[event["uuid"]] = event["properties"]["aggregate_revision"]
            return {"results": {row["uuid"]: {"result": "ok"} for row in body["batch"]}}

        m.publish(m.events(data, DAY), ENV, send)
        self.assertEqual([len(batch) for batch in captures], [100, 24])
        data["daily"].reverse()
        m.publish(m.events(data, DAY), ENV, send)
        self.assertEqual(len(captures), 2)
        # The second late purchase arrives out of order, changing two prior aggregates.
        data["cohorts"][0].update(trials_converted_late=2, late_yearly=1)
        next(row for row in data["daily"] if row["day"] == DAY.isoformat() and row["channel"] == "apple").update(
            trials_converted_late=1, purchases_yearly=1)
        m.publish(m.events(data, DAY), ENV, send)
        m.publish(m.events(data, DAY), ENV, send)
        self.assertEqual([len(batch) for batch in captures], [100, 24, 1, 1])
        self.assertEqual(len(published), 124)
        cohort = captures[2][0]["properties"]
        self.assertEqual([cohort[k] for k in ("start_day", "trials_converted", "trials_ended_unconverted",
                                              "trials_converted_late")], [first_day, 3, 3, 2])
        self.assertEqual(captures[3][0]["properties"]["channel"], "apple")

    def test_revision_lookups_are_bounded_to_the_utc_days_in_each_batch(self):
        queries = []
        def send(url, key, body):
            if url == m.QUERY:
                queries.append(body["query"]["query"])
                return {"results": []}
            return {"results": {e["uuid"]: {"result": "ok"} for e in body["batch"]}}
        m.publish(list(reversed(m.events(totals(26), DAY))), ENV, send)
        self.assertEqual(len(queries), 2)
        for query, start, end in zip(queries, (DAY - timedelta(days=25), DAY), (DAY, DAY + timedelta(days=1))):
            self.assertIn(f"timestamp >= toDateTime('{start} 00:00:00', 'UTC')", query)
            self.assertIn(f"timestamp < toDateTime('{end} 00:00:00', 'UTC')", query)

    def test_cancellation_only_returns_a_decision_and_invalid_response_fails_closed(self):
        for value, expected in [(0, "clear"), (24689, "alarm")]:
            self.assertEqual(m.cancellation_status({"overdue": value}), expected)
        for bad in [None, {}, {"overdue": "0"}, {"overdue": False}, {"overdue": -1}, {"overdue": 0, "extra": "private"}]:
            with self.assertRaises(ValueError):
                m.cancellation_status(bad)

    def test_role_and_connection_are_pinned_and_psql_gets_no_posthog_or_github_secret(self):
        fake = mock.Mock(return_value=mock.Mock(stdout='{"overdue":0}',returncode=0))
        self.assertEqual(m.read_database(ENV, True, fake), {"overdue": 0})
        command, params = fake.call_args.args[0], fake.call_args.kwargs
        self.assertNotIn("synthetic", repr(command))
        self.assertIn("begin read only", params["input"].lower())
        self.assertIn("set local role still_lifecycle_reader", params["input"].lower())
        self.assertIn("still_lifecycle.cancellation_watch", params["input"])
        self.assertNotIn("private.", params["input"])
        self.assertEqual(params["env"]["PGSSLMODE"], "verify-full")
        certificate = Path(params["env"]["PGSSLROOTCERT"]).read_text()
        self.assertEqual(hashlib.sha256(ssl.PEM_cert_to_DER_cert(certificate)).hexdigest(),
                         "807025ad50d4ed219d2c9c7d299c004f824eb00cf7f65afef607d07b72e6cafa")
        self.assertNotIn("POSTHOG_AGENT_KEY", params["env"])
        for source, target in [("still_lifecycle_reporter", "postgres"), (REF, "b"*20), (".supabase.com", ".untrusted.com"),
                               ("/postgres", "/postgres?options=anything"), (":5432", ":6123")]:
            bad = dict(ENV)
            bad["STILL_LIFECYCLE_READONLY_DB_URL"] = bad["STILL_LIFECYCLE_READONLY_DB_URL"].replace(source, target)
            with self.assertRaises(ValueError):
                m.read_database(bad, False, fake)
        self.assertEqual(fake.call_count, 1)

    def test_incomplete_revision_lookups_never_trigger_a_duplicate_capture(self):
        for error in ({"error": "failed"}, {"query_status": {"complete": False}},
                      {"query_status": {"error": "partial"}}, {"hasMore": True}, {"has_more": True},
                      {"warnings": ["partial results"]}):
            send = mock.Mock(return_value={"results": [], **error})
            with self.assertRaises(ValueError):
                m.publish(m.events(totals(), DAY), ENV, send)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(send.call_args.args[0], m.QUERY)

    def test_failed_ingest_is_not_acknowledged(self):
        def send(url, *_):
            return {"results": [] if url == m.QUERY else {}}
        with self.assertRaises(ValueError):
            m.publish(m.events(totals(), DAY), ENV, send)

    def test_plan_reads_only_and_fails_loudly_without_printing_counts_or_private_errors(self):
        data = totals()
        data["daily"][0]["refunds"] = 24689
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output), mock.patch.dict(os.environ, ENV):
            with mock.patch.object(m, "read_database", return_value=data), mock.patch.object(m, "publish") as publish:
                self.assertEqual(m.main(["plan"], now=datetime(2026,12,22,tzinfo=timezone.utc)), 0)
                publish.assert_not_called()
            with mock.patch.object(m, "read_database", side_effect=ValueError("private record 24689")):
                self.assertEqual(m.main(["apply"]), 1)
        self.assertNotRegex(output.getvalue(), "private record|24689|synthetic")
