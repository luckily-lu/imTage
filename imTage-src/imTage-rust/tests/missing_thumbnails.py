"""Exercise selective cache cleanup against a real host in a disposable library."""
import argparse
import json
import socket
import sqlite3
import struct
import subprocess
import time
import uuid
import zlib
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory


def png(seed):
    def chunk(kind, payload):
        return (struct.pack(">I", len(payload)) + kind + payload
                + struct.pack(">I", zlib.crc32(kind + payload)))
    pixels = b"".join(b"\0" + bytes((x + y * seed) % 256 for x in range(96 * 3)) for y in range(96))
    header = struct.pack(">IIBBBBB", 96, 96, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")


@contextmanager
def run_host(exe, data):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    proc = subprocess.Popen([exe, "--data", data, "--local-port", str(port), "--lan-port", "0",
                             "--discovery-port", "0", "--model-root", data / "no-model"],
                            stdout=subprocess.DEVNULL)
    def api(path, body=None, *, rejected=False):
        with closing(HTTPConnection("127.0.0.1", port, timeout=30)) as conn:
            headers = {"Authorization": "Bearer " + (data / "local-token").read_text().strip(),
                       "Content-Type": "application/json", "Idempotency-Key": uuid.uuid4().hex}
            conn.request("POST" if body is not None else "GET", "/v1/" + path,
                         json.dumps(body) if body is not None else None, headers)
            reply = conn.getresponse()
            raw = reply.read()
            if rejected:
                assert 400 <= reply.status < 500, (path, reply.status, raw)
                return json.loads(raw)
            if reply.status != 200:
                raise RuntimeError(path, reply.status, raw)
            return raw if reply.getheader("Content-Type") == "image/webp" else json.loads(raw)
    try:
        deadline = time.monotonic() + 30
        while True:
            try:
                assert Path(api("admin/status")["dataDir"]).resolve() == data.resolve()
                break
            except (OSError, RuntimeError):
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise
                time.sleep(.1)
        yield api
    finally:
        if proc.poll() is None:
            try:
                api("admin/shutdown", {})
                proc.wait(8)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()


def run(exe, root):
    data = root / "library"
    dbpath = data / "rust-library.sqlite3"
    def query(sql, *args):
        with closing(sqlite3.connect(dbpath.as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql, args).fetchall()
    def stored(name):
        return query("select id,pack,off,len,thumb_version from photos where name=?", name + ".png")[0]
    def pack_path(number):
        return data / "packs" / f"thumb-{number:06}.pack"
    def thumb(name):
        _, pack, offset, length, _ = stored(name)
        with pack_path(pack).open("rb") as f:
            f.seek(offset)
            return f.read(length)
    def disk_bytes():
        return sum(f.stat().st_size for sub in ("packs", "preview-cache") for f in (data / sub).glob("*") if f.is_file())
    def scan(api, route, body):
        task = api("admin/" + route, body)["id"]
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            state, error = query("select state,error from tasks where id=?", task)[0]
            if state == "completed":
                return
            assert state in ("queued", "counting", "running"), (state, error)
            time.sleep(.05)
        raise TimeoutError(task)
    originals = {}
    for folder, names in (("one", ("absent", "returned", "good")), ("two", ("other",)), ("archive", ("sealed",))):
        (root / folder).mkdir()
        for name in names:
            path = root / folder / (name + ".png")
            path.write_bytes(png(len(originals) + 1))
            originals[name] = path
    with run_host(exe, data) as api:
        for folder in ("one", "two", "archive"):
            scan(api, "import", {"path": str(root / folder), "autoTag": False})
        sources = {label: str(i) for label, i in query("select label,id from sources")}
        pid = str(stored("absent")[0])
        for op, fields in (("favorite", {"value": True}), ("tag_add", {"tag": "retained-tag"})):
            version = query("select version from photos where id=?", pid)[0][0]
            assert api("actions", dict(action=op, ids=[pid], versions={pid: version}, **fields))["items"][0]["ok"]
        before = {name: thumb(name) for name in originals}
        previews = {}
        for name in originals:
            photo = stored(name)[0]
            assert api(f"photos/{photo}/thumb") == before[name]
            previews[name] = api(f"photos/{photo}/preview")
        assert len(list((data / "preview-cache").glob("*.webp"))) == len(originals)
        api("admin/sources/remove", {"sourceId": sources["archive"]})
        for name in ("absent", "returned", "other"):
            originals[name].rename(root / name)
        for folder in ("one", "two"):
            scan(api, "rescan", {"sourceId": sources[folder]})
        (root / "returned").rename(originals["returned"])
        assert api("admin/status")["missingCount"] == 3
        assert api("admin/status")["missingReclaimableCount"] == 3
        assert api("admin/status")["missingReclaimableBytes"] > 0
        cleanup = "admin/thumbs/clear-missing"
        for invalid in ({}, {"confirmed": True, "sourceId": None}, {"confirmed": True, "sourceId": "9999"}):
            api(cleanup, invalid, rejected=True)
        # A damaged shared volume must leave every old pointer and all previews intact.
        pack = stored("absent")[1]
        assert {stored(n)[1] for n in originals} == {pack}
        file = pack_path(pack)
        saved = file.read_bytes()
        file.write_bytes(saved[:1])
        failure = api(cleanup, {"confirmed": True, "sourceId": sources["one"]}, rejected=True)
        assert failure.get("error") and stored("absent")[1] == pack and file.exists()
        file.write_bytes(saved)
        size = disk_bytes()
        good_version = query("select version from photos where name='good.png'")
        result = api(cleanup, {"confirmed": True, "sourceId": sources["one"]})
        assert result["clearedThumbs"] == result["clearedPreviews"] == result["skipped"] == 1, result
        assert result["reclaimedBytes"] == size - disk_bytes() == len(before["absent"]) + len(previews["absent"])
        assert not file.exists() and stored("absent")[1:] == (None, None, None, 0)
        assert query("select version from photos where name='good.png'") == good_version
        for name in ("good", "returned", "other", "sealed"):
            assert thumb(name) == before[name]
        assert api(f"photos/{stored('good')[0]}/thumb") == before["good"]
        size = disk_bytes()
        result = api(cleanup, {"confirmed": True})
        assert result["clearedThumbs"] == result["clearedPreviews"] == 1, result
        assert result["reclaimedBytes"] == size - disk_bytes() == len(before["other"]) + len(previews["other"])
        assert api("admin/status")["missingCount"] == 3
        assert api("admin/status")["missingReclaimableCount"] == 1
        assert api(cleanup, {"confirmed": True})["reclaimedBytes"] == 0
        (root / "absent").rename(originals["absent"])
        scan(api, "rescan", {"sourceId": sources["one"]})
        assert str(stored("absent")[0]) == pid and thumb("absent") == before["absent"]
        assert query("select favorite,missing from photos where id=?", pid) == [(1, 0)]
        assert query("select t.id from assignments a join tags t using(tid) where a.photo=?", pid) == [("retained-tag",)]
        assert api("admin/status")["missingCount"] == 1
    # A crash may leave either the unfinished replacement or the retired volume journaled.
    orphan = 7777
    pack_path(orphan).write_bytes(b"unreferenced")
    with closing(sqlite3.connect(dbpath)) as db:
        db.executemany("insert into thumbnail_pack_gc(pack) values(?)", [(orphan,), (stored("good")[1],)])
        db.commit()
    with run_host(exe, data) as api:
        assert not pack_path(orphan).exists()
        assert api(f"photos/{pid}/thumb") == before["absent"]
        for name in ("good", "returned", "sealed"):
            assert thumb(name) == before[name]
        # A restored copy keeps the archived file's metadata but needs its own pack slice.
        copies = root / "copies"
        copies.mkdir()
        (copies / "copy.png").write_bytes(originals["sealed"].read_bytes())
        scan(api, "import", {"path": str(copies), "autoTag": False})
        assert stored("copy")[1:3] != stored("sealed")[1:3]
        # Query the newly appended slice through the host while its old reader is cached.
        assert api(f"photos/{stored('copy')[0]}/thumb") == before["sealed"]
        moved = root / "moved"
        moved.mkdir()
        originals["sealed"].rename(moved / "moved.png")
        old_id = stored("sealed")[0]
        scan(api, "import", {"path": str(moved), "autoTag": False})
        assert stored("moved")[0] == old_id
    with closing(sqlite3.connect(dbpath)) as db:
        db.execute("delete from pack_meta")
        db.commit()
    with run_host(exe, data) as api:
        assert thumb("moved") == thumb("copy") == before["sealed"]
        api("admin/thumbs/clear", {"confirmed": True})
        pid = str(stored("absent")[0])
        def versions():
            page = api("photos?limit=96")
            item = next(i for i in page["items"] if i["id"] == pid)
            tag = next(t for t in api("tags")["items"] if t["id"] == "retained-tag")
            folder = next(f for f in api("folders")["items"] if f["label"] == "one")
            return page["revision"], [i["thumbnailVersion"] for i in (item, api(f"photos/{pid}"), tag, folder)]
        rev, cached = versions()
        assert cached == [0] * 4, cached
        assert api(f"photos/{pid}/thumb") == before["absent"]
        folder_cover = next(f for f in api("folders")["items"] if f["label"] == "one")["coverId"]
        assert api(f"photos/{folder_cover}/thumb")
        assert versions() == (rev, [1] * 4), versions()
        assert query("pragma integrity_check") == [("ok",)]
    data = root / "solo-library"
    dbpath = data / "rust-library.sqlite3"
    with run_host(exe, data) as api:
        folder = root / "solo-source"
        folder.mkdir()
        photo = folder / "solo.png"
        photo.write_bytes(png(20))
        scan(api, "import", {"path": str(folder), "autoTag": False})
        photo.unlink()
        scan(api, "rescan", {"all": False, "sourceId": str(query("select id from sources")[0][0])})
        size = disk_bytes()
        assert size > 0
        result = api(cleanup, {"confirmed": True})
        assert result["clearedThumbs"] == 1 and result["reclaimedBytes"] == size and disk_bytes() == 0
        assert api("admin/status")["missingCount"] == 1
        assert api("admin/status")["missingReclaimableCount"] == 0
        assert api("admin/status")["missingReclaimableBytes"] == 0
        assert api("admin/tasks")["sources"][0]["missingReclaimableCount"] == 0
        assert not list((data / "packs").glob("*.pack"))
    print("OK: mixed and empty packs, scoped and global cleanup, byte counts, rollback, metadata, rescan, archive copy/move, restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="imtage-missing-") as tmp:
        run(args.host.resolve(), Path(tmp).resolve())
