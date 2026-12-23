"""Redeem one database-authorized retry without routing credentials through pg_net."""
import http.client
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit

CA = Path(__file__).resolve().parent / "certs/supabase-root-2021.crt"
REDEEM = "select still_retry.redeem();\n"
CHECK = "select current_user='still_cancellation_relay' and has_function_privilege(current_user,'still_retry.redeem()','EXECUTE');\n"


def relay(env, *, apply=False, run=subprocess.run, connect=http.client.HTTPSConnection):
    ref = env["SUPABASE_PRODUCTION_PROJECT_REF"]
    url = urlsplit(env["STILL_CANCELLATION_RELAY_DB_URL"])
    if not (re.fullmatch(r"[a-z]{20}", ref) and url.scheme in ("postgres", "postgresql")
            and url.username == f"still_cancellation_relay.{ref}" and url.password
            and url.path == "/postgres" and not url.query and not url.fragment
            and url.port == 5432 and url.hostname
            and re.fullmatch(r"aws-[0-9]+-[a-z0-9-]+[.]pooler[.]supabase[.]com", url.hostname)):
        raise ValueError("Invalid relay connection")
    pg = {"PGHOST": url.hostname, "PGPORT": "5432", "PGUSER": url.username,
          "PGPASSWORD": unquote(url.password), "PGDATABASE": "postgres",
          "PGCONNECT_TIMEOUT": "10", "PGSSLMODE": "verify-full",
          "PGSSLROOTCERT": str(CA), "PATH": os.defpath}
    reply = run(["psql", "-XqAtw", "--set=ON_ERROR_STOP=1"], input=REDEEM if apply else CHECK,
                env=pg, text=True, capture_output=True, timeout=25)
    if reply.returncode or reply.stderr:
        raise RuntimeError("Relay query refused")
    if not apply:
        if reply.stdout != "t\n":
            raise RuntimeError("Relay is unavailable")
        return
    if reply.stdout == "\n":
        return
    if not re.fullmatch(r"[a-f0-9]{64}\n", reply.stdout):
        raise RuntimeError("Unexpected relay result")
    # No redirect following. A lost reply is left to the next scheduled opportunity.
    conn = connect(f"{ref}.supabase.co", timeout=65)
    try:
        conn.request("POST", "/functions/v1/retry-web-cancellations", body=b"{}",
                     headers={"Authorization": "Bearer " + reply.stdout[:-1], "Content-Type": "application/json"})
        if conn.getresponse().status != 204:
            raise RuntimeError("Retry worker did not confirm completion")
    finally:
        conn.close()


def main(args):
    if args not in (["check"], ["apply"]):
        return 2
    try:
        relay(os.environ, apply=args == ["apply"])
    except Exception:
        print("Cancellation relay failed. Check protected configuration and worker availability.", file=sys.stderr)
        return 1
    print("Cancellation relay check passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
