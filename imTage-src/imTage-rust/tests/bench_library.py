"""Measure the local HTTP API of a running imTage library. All requests are GETs."""
import argparse
import json
import math
import sqlite3
import statistics
import time
import uuid
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installation", type=Path)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--runs", type=int, default=30)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    data = (args.data or args.installation / "imTage-rust-data").resolve()
    port = args.port or int((args.installation / "local-port.txt").read_text(encoding="utf-8-sig"))
    token = (data / "local-token").read_text().strip()
    if args.runs < 1:
        parser.error("runs must be positive")

    def get(path, **params):
        conn = HTTPConnection("127.0.0.1", port, timeout=60)
        try:
            conn.request("GET", path + "?" + urlencode(params), headers={"Authorization": "Bearer " + token})
            reply = conn.getresponse()
            body = reply.read()
            if reply.status != 200:
                raise RuntimeError(f"{path} returned HTTP {reply.status}")
            return json.loads(body)
        finally:
            conn.close()

    if Path(get("/v1/admin/status")["dataDir"]).resolve() != data:
        raise ValueError("port belongs to a different library")
    with sqlite3.connect((data / "rust-library.sqlite3").as_uri() + "?mode=ro", uri=True) as db:
        folder = db.execute("select folder from folder_stats order by active_count desc limit 1").fetchone()[0]
        popular = [r[0] for r in db.execute(
            "select t.id from tags t join tag_stats s on s.tid=t.tid where t.hidden=0 order by s.photo_count desc limit 2")]
    scenarios = [
        ("latest", "/v1/photos", {"limit": 96}),
        ("favorites", "/v1/photos", {"favorites": "true", "limit": 96}),
        ("large folder", "/v1/photos", {"folder": folder, "limit": 96}),
        ("trash", "/v1/photos", {"trash": "true", "limit": 96}),
        ("common filename", "/v1/photos", lambda i: {"q": ".jpg", "limit": 96 + i % 155}),
        ("random favorites", "/v1/photos", lambda i: {
            "favorites": "true", "sort": "random", "seed": f"benchmark{i}", "limit": 96}),
        ("tag intersection count", "/v1/photos/count", {"include": ",".join(popular)}),
        ("filename miss", "/v1/photos", {"q": "zzimtagebaselinemissingzz", "limit": 96}),
        ("two-character miss", "/v1/photos", {"q": "氙氚", "limit": 96}),
        ("two popular tags", "/v1/photos", {"include": ",".join(popular), "sort": "fit", "limit": 96}),
        ("random", "/v1/photos", {"sort": "random", "limit": 96, "seed": "benchmark"}),
        ("global tags", "/v1/tags", {"limit": 240}),
        ("global tags page two", "/v1/tags", {"limit": 240, "offset": 240}),
        ("folder tags", "/v1/tags", {"folder": folder, "limit": 240}),
        ("folders", "/v1/folders", {}),
        ("task status", "/v1/admin/tagging", {}),
    ]
    report = {}
    for name, path, query in scenarios:
        times = []
        for i in range(args.runs):
            params = dict(query(i) if callable(query) else query)
            if path in ("/v1/photos", "/v1/photos/count", "/v1/tags"):
                params["requestId"] = uuid.uuid4().hex
            start = time.perf_counter()
            result = get(path, **params)
            times.append((time.perf_counter() - start) * 1000)
            ids = [i["id"] for i in result.get("items", [])]
            if len(set(ids)) != len(ids):
                raise ValueError(f"duplicate IDs in {name}")
        ordered = sorted(times)
        report[name] = dict(n=len(times), first_ms=round(times[0], 2),
                            median_ms=round(statistics.median(times), 2),
                            p95_ms=round(ordered[math.ceil(.95 * len(times)) - 1], 2),
                            max_ms=round(ordered[-1], 2))
        print(name, report[name], flush=True)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
