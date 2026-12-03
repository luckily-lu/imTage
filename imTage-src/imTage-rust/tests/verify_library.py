"""Check keyset order against SQLite and exercise reversible actions on an explicit fixture."""
import argparse
import json
import math
import sqlite3
import threading
import time
import uuid
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--write-fixture", action="store_true")
    parser.add_argument("--check-reader", action="store_true")
    parser.add_argument("--folder-edits", action="store_true", help="check 30 edit/undo pairs on the writable fixture")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.folder_edits and not args.write_fixture:
        parser.error("--folder-edits requires --write-fixture")
    data = args.data.resolve()
    token = (data / "local-token").read_text().strip()
    db = sqlite3.connect((data / "rust-library.sqlite3").as_uri() + "?mode=ro", uri=True)
    report = {}

    def api(path, query=None, body=None, key=None, status=200):
        with_headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
        if key:
            with_headers["Idempotency-Key"] = key
        conn = HTTPConnection("127.0.0.1", args.port, timeout=120)
        try:
            conn.request("POST" if body is not None else "GET", path + "?" + urlencode(query or {}),
                         json.dumps(body).encode() if body is not None else None, with_headers)
            response = conn.getresponse()
            result = json.loads(response.read())
            if response.status != status:
                raise RuntimeError((path, response.status, result))
            return result
        finally:
            conn.close()

    assert Path(api("/v1/admin/status")["dataDir"]).resolve() == data
    visible = "archived=0 and missing=0 and recycled=0"
    def verify_pages(label, params, ids, depth):
        cursor = None
        pages = 0
        seen = set()
        for start in range(0, depth * 96, 96):
            response = api("/v1/photos", dict(params, limit=96, **({"cursor": cursor} if cursor else {})))
            items = [int(i["id"]) for i in response["items"]]
            assert items == ids[start:start+96], (label, pages + 1)
            assert not seen.intersection(items)
            seen.update(items)
            pages += 1
            cursor = response["nextCursor"]
            if not cursor:
                assert start + len(items) == len(ids)
                break
        report[label] = {"pages": pages, "photos": len(seen)}

    def ordered(where, length):
        return [r[0] for r in db.execute("select id from photos where " + where +
                                         " order by imported desc,id desc limit ?", (length,))]
    verify_pages("latest", {}, ordered(visible, 48000), 500)
    if args.check_reader:
        latest = ordered(visible, 48200)
        for page_no in [1, 50, 500]:
            pos = (page_no - 1) * 96
            times = []
            for _ in range(30):
                start = time.perf_counter()
                result = api("/v1/photos", {"anchor": latest[pos], "limit": 96})
                times.append((time.perf_counter()-start)*1000)
                first = max(0, pos - 47)
                assert result["anchored"] and [int(r["id"]) for r in result["items"]] == latest[first:first+96]
            if result["hasPrevious"]:
                previous = api("/v1/photos", {"previous": latest[first], "atRevision": result["revision"], "limit": 96})
                assert [int(r["id"]) for r in previous["items"]] == latest[max(0,first-96):first]
            following = api("/v1/photos", {"cursor":result["nextCursor"], "limit":96})
            assert [int(r["id"]) for r in following["items"]] == latest[first+96:first+192]
            report[f"reader page {page_no}"] = {"n":len(times),"p95_ms":round(sorted(times)[28],2)}
    verify_pages("favorites", {"favorites": "true"}, ordered(visible + " and favorite=1", 48000), 500)
    popular = list(db.execute("select t.id,t.tid from tags t join tag_stats s on s.tid=t.tid "
                              "where t.hidden=0 order by s.photo_count desc limit 2"))
    expected = db.execute("select p.id from assignments a join assignments b on b.photo=a.photo "
                          "join photos p on p.id=a.photo where a.tid=? and b.tid=? and "
                          "a.weight_q is not null and b.weight_q is not null and " + visible +
                          " order by min(a.weight_q,b.weight_q) desc,p.imported desc,p.id desc limit 288",
                          [row[1] for row in popular])
    fit_ids = [r[0] for r in expected]
    fit_params = {"include": ",".join(r[0] for r in popular), "sort": "fit"}
    verify_pages("fit intersection", fit_params, fit_ids, 3)
    if args.check_reader:
        result = api("/v1/photos", dict(fit_params, anchor=fit_ids[150], limit=96))
        assert [int(row["id"]) for row in result["items"]] == fit_ids[103:199]
        previous = api("/v1/photos", dict(fit_params,previous=fit_ids[103],atRevision=result["revision"],limit=96))
        assert [int(row["id"]) for row in previous["items"]] == fit_ids[7:103]
    seed = {"sort": "random", "seed": "fixture-order", "favorites": "true", "limit": 5}
    def random_ids():
        ids = []
        params = dict(seed)
        for _ in range(4):
            page = api("/v1/photos", params)
            ids.extend(row["id"] for row in page["items"])
            if not page["nextCursor"]:
                break
            params["cursor"] = page["nextCursor"]
        return ids
    shuffled = random_ids()
    assert shuffled == random_ids() and len(set(shuffled)) == len(shuffled)
    report["seeded favorites"] = len(shuffled)
    if args.write_fixture:
        if args.folder_edits:
            # Pick a leaf: the API includes subfolders, while the reference SQL is physical-folder only.
            folder, size = db.execute("select f.id,s.active_count from folders f join folder_stats s on s.folder=f.id "
                                      "where not exists(select 1 from folders c where c.source=f.source and c.id!=f.id "
                                      "and (f.rel='' or substr(c.rel,1,length(f.rel)+1)=f.rel||'/')) "
                                      "order by s.active_count desc limit 1").fetchone()
            blocks = db.execute("select count(distinct (id >> 13)) from photos where folder=? and "+visible,(folder,)).fetchone()[0]
            def parts():
                return db.execute("select count(*) from folder_tag_parts where folder=?", (folder,)).fetchone()[0]
            deadline = time.monotonic()+180
            while parts() != blocks:
                if time.monotonic()>deadline:
                    raise TimeoutError("folder parts were not ready")
                time.sleep(.25)
            tag = "perf-block-"+uuid.uuid4().hex
            pid, version = db.execute("select id,version from photos where folder=? and thumb_version>0 and "
                                      +visible+" order by imported desc,id desc limit 1",(folder,)).fetchone()
            pid = str(pid)
            durations = []
            for _ in range(30):
                for op, count in [("tag_add",1),("tag_clear",0)]:
                    payload = dict(action=op, ids=[pid], versions={pid:version}, tag=tag)
                    item = api("/v1/actions",body=payload,key=uuid.uuid4().hex)["items"][0]
                    assert item["ok"]
                    version = item["version"]
                    assert parts() >= blocks-1
                    start=time.perf_counter()
                    rows=api("/v1/tags", {"folder":folder,"q":tag,"limit":240})["items"]
                    durations.append((time.perf_counter()-start)*1000)
                    hits=[r for r in rows if r["id"]==tag]
                    # A text search also returns known dictionary tags with zero photos.
                    assert [(r["count"],r["coverId"]) for r in hits] == [(count,pid if count else None)]
            report["folder tags after edit"] = {"photos":size,"blocks":blocks,"n":len(durations),
                "median_ms":round(sorted(durations)[len(durations)//2],2),
                "p95_ms":round(sorted(durations)[math.ceil(.95*len(durations))-1],2),
                "max_ms":round(max(durations),2)}
            print("folder after edit",report["folder tags after edit"],flush=True)
        rows = list(db.execute("select id,version from photos where " + visible +
                               " and favorite=0 order by id limit 500"))
        assert len(rows) == 500
        versions = {str(i): v for i, v in rows}
        stamp = uuid.uuid4().hex
        tag = "perf-check-" + stamp
        read_samples, errors = [], []
        stop = threading.Event()
        def browse():
            try:
                while not stop.is_set():
                    start = time.perf_counter()
                    api("/v1/photos", {"limit": 96})
                    read_samples.append((time.perf_counter() - start) * 1000)
                    stop.wait(.025)
            except Exception as exc:
                errors.append(exc)
        other = threading.Thread(target=browse)
        other.start()
        try:
            for count in [1, 96, 500]:
                ids = list(versions)[:count]
                for op, extra in [("favorite", {"value": True}), ("favorite", {"value": False}),
                                  ("tag_add", {"tag": tag}), ("trash", {}), ("restore", {}),
                                  ("tag_block", {"tag": tag}), ("tag_clear", {"tag": tag})]:
                    before = api("/v1/photos", {"limit": 1})["nextCursor"]
                    payload = dict(action=op, ids=ids, versions={i: versions[i] for i in ids}, **extra)
                    key = uuid.uuid4().hex
                    start = time.perf_counter()
                    result = api("/v1/actions", body=payload, key=key)
                    duration = (time.perf_counter() - start) * 1000
                    assert result == api("/v1/actions", body=payload, key=key)
                    assert len(result["items"]) == count and all(i["ok"] for i in result["items"])
                    versions.update({r["id"]: r["version"] for r in result["items"]})
                    conflict = dict(payload, ids=ids[:1])
                    assert api("/v1/actions", body=conflict, key=uuid.uuid4().hex)["items"][0]["error"] == "VERSION_CONFLICT"
                    api("/v1/photos", {"cursor": before, "limit": 1}, status=409)
                    expected_count = count if op in ("tag_add", "restore") else 0
                    assert api("/v1/photos/count", {"include": tag})["count"] == expected_count
                    if expected_count:
                        cover = db.execute("select cover_photo from tag_stats join tags using(tid) where id=?", (tag,)).fetchone()[0]
                        if cover is not None:
                            assert str(cover) in ids
                    report[f"{count} {op} {extra.get('value','')}"] = round(duration, 2)
        finally:
            stop.set()
            other.join()
        if errors:
            raise errors[0]
        report["concurrent latest"] = {"n": len(read_samples),
                                       "p95_ms": round(sorted(read_samples)[math.ceil(.95*len(read_samples))-1], 2)}
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
