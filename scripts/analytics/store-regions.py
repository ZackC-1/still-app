"""Render Chrome's daily installs by region as an aggregate PostHog SQL view."""
import argparse
import csv
from datetime import datetime
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("export", type=Path)
args = parser.parse_args()
if "midpefhbieafmeboompbboemeahjjnkf" not in args.export.name:
    parser.error("Use the original CSV from the Still Chrome listing")
with args.export.open(encoding="utf-8-sig", newline="") as src:
    reader = csv.reader(src)
    if next(reader) != ["Installs by region"]:
        parser.error("Choose the Installs by region CSV")
    header = next(reader)
    if header[0] != "Date" or len(set(header)) != len(header):
        parser.error("Expected one column per publisher region")
    observations = []
    dates = set()
    for row in reader:
        day = datetime.strptime(row[0], "%m/%d/%y").date().isoformat()
        if day in dates or len(row) != len(header):
            parser.error("Duplicate date or incomplete row")
        dates.add(day)
        for region, cell in zip(header[1:], row[1:]):
            if not region or not all(ch.isalpha() or ch in " -.,()’'" for ch in region):
                parser.error("Unexpected region name")
            if cell == "":
                continue
            n = int(cell)
            if n < 0:
                parser.error("Installs must be nonnegative")
            if n:
                label = region.replace("'", "''")
                observations.append(f"    ('{day}', '{label}', {n})")
if not observations:
    parser.error("No regional installs in this export")
print("SELECT toDateTime(r.1, 'UTC') AS timestamp, r.2 AS region, r.3 AS installs")
print("FROM (SELECT arrayJoin([\n" + ",\n".join(observations) + "\n]) AS r)")
