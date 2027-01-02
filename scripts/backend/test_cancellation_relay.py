"""Synthetic database and HTTP only."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
from unittest import TestCase, mock

SPEC = importlib.util.spec_from_file_location("relay", Path(__file__).with_name("cancellation-relay.py"))
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)
REF = "a" * 20
URL = f"postgres://still_cancellation_relay.{REF}:synthetic@aws-0-us-west-2.pooler.supabase.com:5432/postgres"
ENV = {"SUPABASE_PRODUCTION_PROJECT_REF": REF, "STILL_CANCELLATION_RELAY_DB_URL": URL,
       "PGOPTIONS": "unsafe", "GITHUB_TOKEN": "unrelated"}
TOKEN = "b" * 64


class RelayTests(TestCase):
    def setUp(self):
        self.run = mock.Mock(return_value=subprocess.CompletedProcess([], 0, TOKEN+"\n", ""))
        self.connect = mock.Mock()
        self.conn = self.connect.return_value
        self.conn.getresponse.return_value.status = 204

    def invoke(self, apply=True, env=ENV):
        m.relay(env, apply=apply, run=self.run, connect=self.connect)

    def test_one_fixed_request_and_no_ambient_credentials(self):
        self.invoke()
        args, opts = self.run.call_args
        self.assertNotIn("synthetic", repr(args))
        self.assertEqual(opts["input"], "select still_retry.redeem();\n")
        self.assertEqual(opts["env"]["PGSSLMODE"], "verify-full")
        self.assertTrue(Path(opts["env"]["PGSSLROOTCERT"]).is_file())
        self.assertNotIn("PGOPTIONS", opts["env"])
        self.assertNotIn("GITHUB_TOKEN", opts["env"])
        self.connect.assert_called_once_with(f"{REF}.supabase.co", timeout=65)
        self.conn.request.assert_called_once_with("POST", "/functions/v1/retry-web-cancellations",
            body=b"{}", headers={"Authorization": "Bearer "+TOKEN, "Content-Type": "application/json"})
        self.conn.close.assert_called_once()

    def test_empty_slot_and_manual_check_never_call_the_worker(self):
        self.run.return_value.stdout = "\n"
        self.invoke()
        self.run.return_value.stdout = "t\n"
        self.invoke(False)
        self.assertEqual(self.run.call_args.kwargs["input"], m.CHECK)
        self.connect.assert_not_called()

    def test_only_pinned_target_and_role(self):
        for old, new in [(REF,"c"*20), ("still_cancellation_relay","postgres"), ("5432","6543"),
                         ("supabase.com","supabase.com.invalid"), ("/postgres","/postgres?sslmode=disable")]:
            with self.assertRaises(ValueError):
                self.invoke(env={**ENV, "STILL_CANCELLATION_RELAY_DB_URL": URL.replace(old,new)})
        self.run.assert_not_called()

    def test_malformed_response_or_process_failure_never_dispatches(self):
        for value in ["", "t\n", TOKEN, TOKEN+"\n"+TOKEN+"\n", "x"*64+"\n"]:
            self.run.return_value.stdout = value
            with self.assertRaises(RuntimeError):
                self.invoke()
        self.run.return_value = subprocess.CompletedProcess([], 1, TOKEN+"\n", URL)
        with self.assertRaises(RuntimeError):
            self.invoke()
        self.connect.assert_not_called()

    def test_no_redirect_or_replay_on_unconfirmed_result(self):
        for status in [200, 301, 401, 503]:
            self.conn.reset_mock()
            self.conn.getresponse.return_value.status = status
            with self.assertRaises(RuntimeError):
                self.invoke()
            self.conn.request.assert_called_once()
            self.conn.close.assert_called_once()

    def test_no_diagnostics_in_public_run(self):
        out = io.StringIO()
        with mock.patch.object(m, "relay", side_effect=RuntimeError(URL + TOKEN)), \
                contextlib.redirect_stderr(out), contextlib.redirect_stdout(out):
            self.assertEqual(m.main(["apply"]), 1)
            self.assertEqual(m.main(["apply", "other"]), 2)
        self.assertNotIn(TOKEN, out.getvalue())
        self.assertNotIn(URL, out.getvalue())
