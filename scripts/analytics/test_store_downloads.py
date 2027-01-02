"""Exercise the download import with synthetic publisher exports and archives."""
import csv
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("store-downloads.py")
CHROME_REPORT = "midpefhbieafmeboompbboemeahjjnkf-installs.csv"
APPLE_HEADER = (
    "Date,iPhone Total Downloads,iPad Total Downloads,iPod Total Downloads,"
    "Desktop Total Downloads,Apple TV Total Downloads,Apple Vision Total Downloads\n"
)
FIREFOX_URL = (
    "# https://addons.mozilla.org/en-US/firefox/addon/still-free-yourself/"
    "statistics/downloads-day-20261201-20261203.csv\n"
)


class DownloadImportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.archive = self.root / "output.csv"
        self.sql = self.root / "output.sql"

    def fixture(self, name, text, encoding="utf-8"):
        path = self.root / name
        path.write_text(text, encoding=encoding)
        return path

    def run_import(self, *, outputs=None, **inputs):
        archive, sql = outputs or (self.archive, self.sql)
        command = [sys.executable, str(SCRIPT), "--csv", str(archive), "--sql", str(sql)]
        for key, path in inputs.items():
            command.extend((f"--{key}", str(path)))
        return subprocess.run(command, capture_output=True, text=True, check=False)

    def archive_rows(self):
        with self.archive.open(newline="") as stream:
            return list(csv.reader(stream))

    def assert_rejected(self, message, **inputs):
        result = self.run_import(**inputs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertFalse(self.archive.exists())
        self.assertFalse(self.sql.exists())

    def test_merges_apple_device_chrome_installs_and_firefox_downloads(self):
        apple = self.fixture(
            "apple.csv",
            "Name,Still: Reels & Shorts Blocker\nMetric,Total Downloads\n\n"
            + APPLE_HEADER
            + "12/01/26,17,5,0,3,0,1\n",
            encoding="utf-8-sig",
        )
        chrome = self.fixture(CHROME_REPORT, "Installs\nDate,Installs\n12/01/26,31\n")
        firefox = self.fixture("firefox.csv", FIREFOX_URL + "# generated report\ndate,count\n2026-12-02,7\n")
        result = self.run_import(apple=apple, chrome=chrome, firefox=firefox)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.archive_rows(),
            [
                ["day", "store", "device", "downloads"],
                ["2026-12-01", "Apple TV", "Apple TV", "0"],
                ["2026-12-01", "Apple Vision", "Apple Vision", "1"],
                ["2026-12-01", "Chrome", "Chrome", "31"],
                ["2026-12-01", "iOS", "iPad", "5"],
                ["2026-12-01", "iOS", "iPhone", "17"],
                ["2026-12-01", "iOS", "iPod", "0"],
                ["2026-12-01", "macOS", "Desktop", "3"],
                ["2026-12-02", "Firefox", "Firefox", "7"],
            ],
        )
        query = self.sql.read_text()
        self.assertIn("toDateTime(r.1, 'UTC') AS timestamp", query)
        self.assertIn("('2026-12-01', 'Chrome', 'Chrome', 31)", query)
        self.assertIn("('2026-12-02', 'Firefox', 'Firefox', 7)", query)

    def test_replaces_the_firefox_window_including_omitted_days(self):
        previous = self.fixture(
            "previous.csv",
            "day,store,device,downloads\n"
            "2026-11-30,Firefox,Firefox,2\n"
            "2026-12-01,Firefox,Firefox,9\n"
            "2026-12-02,Firefox,Firefox,8\n"
            "2026-12-02,Chrome,Chrome,4\n"
            "2026-12-04,Firefox,Firefox,3\n",
        )
        firefox = self.fixture("firefox.csv", FIREFOX_URL + "date,count\n2026-12-01,5\n")
        result = self.run_import(previous=previous, firefox=firefox)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.archive_rows()[1:],
            [
                ["2026-11-30", "Firefox", "Firefox", "2"],
                ["2026-12-01", "Firefox", "Firefox", "5"],
                ["2026-12-02", "Chrome", "Chrome", "4"],
                ["2026-12-04", "Firefox", "Firefox", "3"],
            ],
        )

    def test_refuses_wrong_name_or_headers_for_each_export(self):
        cases = (
            ("apple", "apple.csv", "Name,Another app\n\n" + APPLE_HEADER, "Expected the Still"),
            ("apple", "apple.csv", "Name,Still: Reels & Shorts Blocker\n\nDate,Downloads\n", "grouped by day"),
            ("chrome", "different-extension.csv", "Installs\nDate,Installs\n", "original Still Chrome"),
            ("chrome", CHROME_REPORT, "Users\nDate,Installs\n", "original Still Chrome"),
            ("chrome", CHROME_REPORT, "Installs\nDate,Users\n", "total daily installs"),
            ("firefox", "firefox.csv", "date,count\n2026-12-02,7\n", "date range"),
            ("firefox", "firefox.csv", FIREFOX_URL[2:] + "date,count\n", "Still AMO daily downloads"),
            ("firefox", "firefox.csv", FIREFOX_URL + "week,count\n", "daily AMO downloads"),
        )
        for provider, name, body, message in cases:
            with self.subTest(provider=provider, message=message):
                self.assert_rejected(message, **{provider: self.fixture(name, body)})

    def test_refuses_invalid_firefox_dates(self):
        for body, message in (
            (FIREFOX_URL + "date,count\n2026-12-04,7\n", "outside report dates"),
            (FIREFOX_URL.replace("20261201", "20261204") + "date,count\n", "Invalid AMO report dates"),
        ):
            with self.subTest(message=message):
                self.assert_rejected(message, firefox=self.fixture("firefox.csv", body))

    def test_refuses_bad_counts_and_duplicate_observations(self):
        for count in ("-1", "0.5", "NaN", "Infinity"):
            with self.subTest(count=count):
                path = self.fixture(CHROME_REPORT, f"Installs\nDate,Installs\n12/01/26,{count}\n")
                self.assert_rejected("nonnegative integer count", chrome=path)
        path = self.fixture(CHROME_REPORT, "Installs\nDate,Installs\n12/01/26,3\n12/01/26,4\n")
        self.assert_rejected("Duplicate daily observation", chrome=path)

    def test_refuses_invalid_archives_and_an_empty_import(self):
        self.assert_rejected("No publisher rows supplied")
        header = "day,store,device,downloads\n"
        for body, message in (
            ("date,downloads\n", "Unrecognized archive format"),
            (header + "2026-12-01,Chrome,iPad,1\n", "Invalid archive key"),
            (header + "2026-12-01,Chrome,Chrome,1\n" * 2, "Invalid archive key"),
        ):
            with self.subTest(message=message, body=body):
                self.assert_rejected(message, previous=self.fixture("previous.csv", body))

    def test_refuses_output_overwriting_an_input_or_other_output(self):
        report = "Installs\nDate,Installs\n12/01/26,31\n"
        chrome = self.fixture(CHROME_REPORT, report)
        for outputs in ((chrome, self.sql), (self.archive, self.archive)):
            with self.subTest(outputs=outputs):
                result = self.run_import(outputs=outputs, chrome=chrome)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Choose new output paths", result.stderr)
                self.assertEqual(chrome.read_text(), report)
                self.assertFalse(self.archive.exists())
                self.assertFalse(self.sql.exists())
