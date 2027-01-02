"""Merge Still publisher CSV exports and render a private PostHog SQL view."""
import argparse
import csv
import io
import re
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

CHROME_ID = "midpefhbieafmeboompbboemeahjjnkf"
APPLE_DEVICES = {
    "iPhone": "iOS", "iPad": "iOS", "iPod": "iOS", "Desktop": "macOS",
    "Apple TV": "Apple TV", "Apple Vision": "Apple Vision",
}
COLUMNS = ["day", "store", "device", "downloads"]
VALID = {(store, device) for device, store in APPLE_DEVICES.items()} | {
    ("Chrome", "Chrome"), ("Firefox", "Firefox")
}


def count(value):
    number = Decimal(value)
    if not number.is_finite() or number < 0 or number != int(number):
        raise ValueError("Expected a nonnegative integer count")
    return int(number)


def us_day(value):
    return datetime.strptime(value, "%m/%d/%y").date().isoformat()


def publisher_rows(path, provider):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        if provider == "apple":
            meta = csv.reader(stream)
            if next(meta) != ["Name", "Still: Reels & Shorts Blocker"]:
                raise ValueError("Expected the Still App Store Connect report")
            for row in meta:
                if not row:
                    break
            data = csv.DictReader(stream)
            expected = {f"{device} Total Downloads" for device in APPLE_DEVICES}
            if set(data.fieldnames or []) != expected | {"Date"}:
                raise ValueError("Export Total Downloads by Device, grouped by day")
            for row in data:
                for device, store in APPLE_DEVICES.items():
                    yield us_day(row["Date"]), store, device, count(row[f"{device} Total Downloads"])
        elif provider == "chrome":
            if CHROME_ID not in path.name or next(csv.reader(stream)) != ["Installs"]:
                raise ValueError("Expected the original Still Chrome installs CSV")
            data = csv.DictReader(stream)
            if data.fieldnames != ["Date", "Installs"]:
                raise ValueError("Use Chrome's total daily installs report")
            for row in data:
                yield us_day(row["Date"]), "Chrome", "Chrome", count(row["Installs"])
        else:
            lines = stream.readlines()
            if not any(line.startswith("#") and "/still-free-yourself/statistics/downloads-day-" in line for line in lines):
                raise ValueError("Expected the Still AMO daily downloads export")
            data = csv.DictReader(line for line in lines if not line.startswith("#"))
            if data.fieldnames != ["date", "count"]:
                raise ValueError("Use the daily AMO downloads export")
            for row in data:
                yield date.fromisoformat(row["date"]).isoformat(), "Firefox", "Firefox", count(row["count"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("apple", "chrome", "firefox", "previous"):
        parser.add_argument("--" + key, type=Path)
    parser.add_argument("--csv", required=True, type=Path)
    parser.add_argument("--sql", required=True, type=Path)
    args = parser.parse_args()
    rows = {}
    if args.previous:
        with args.previous.open(newline="") as src:
            old = csv.DictReader(src)
            if old.fieldnames != COLUMNS:
                raise ValueError("Unrecognized archive format")
            for row in old:
                key = date.fromisoformat(row["day"]).isoformat(), row["store"], row["device"]
                if key[1:] not in VALID or key in rows:
                    raise ValueError("Invalid archive key")
                rows[key] = count(row["downloads"])
    for provider in ("apple", "chrome", "firefox"):
        path = getattr(args, provider)
        if path:
            if provider == "firefox":
                # AMO omits days from its CSV. A replacement export can remove an old row.
                match = re.search(
                    r"https://addons\.mozilla\.org/[^\s]*/still-free-yourself/statistics/downloads-day-(\d{8})-(\d{8})\.csv",
                    path.read_text(encoding="utf-8-sig"),
                )
                if not match:
                    raise ValueError("Expected the date range in the original AMO export")
                first, last = (datetime.strptime(d, "%Y%m%d").date().isoformat() for d in match.groups())
                if first > last:
                    raise ValueError("Invalid AMO report dates")
                rows = {key: value for key, value in rows.items()
                        if key[1] != "Firefox" or not first <= key[0] <= last}
            seen = set()
            for day, store, device, value in publisher_rows(path, provider):
                key = day, store, device
                if provider == "firefox" and not first <= day <= last:
                    raise ValueError("AMO observation outside report dates")
                if key in seen:
                    raise ValueError(f"Duplicate daily observation from {provider}")
                seen.add(key)
                rows[key] = value
    if not rows:
        raise ValueError("No publisher rows supplied")
    if args.csv.resolve() == args.sql.resolve() or any(
        path and path.resolve() in {args.csv.resolve(), args.sql.resolve()}
        for path in (args.apple, args.chrome, args.firefox, args.previous)
    ):
        raise ValueError("Choose new output paths separate from the input files")
    csv_buffer = io.StringIO(newline="")
    writer = csv.writer(csv_buffer)
    writer.writerow(COLUMNS)
    literals = []
    for key, value in sorted(rows.items()):
        writer.writerow([*key, value])
        day, store, device = key
        literals.append(f"    ('{day}', '{store}', '{device}', {value})")
    sql = ("SELECT toDateTime(r.1, 'UTC') AS timestamp, r.2 AS store, r.3 AS device, r.4 AS downloads\n"
           "FROM (SELECT arrayJoin([\n" + ",\n".join(literals) + "\n]) AS r)\n")
    args.csv.write_bytes(csv_buffer.getvalue().encode())
    args.sql.write_text(sql)


if __name__ == "__main__":
    main()
