"""Compare import, unchanged rescan and real inference using the same input directory."""
import argparse
import json
import math
import socket
import subprocess
import time
from pathlib import Path
from urllib.request import Request, urlopen


def run(installation, source, data, host_binary=None):
    data.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    command = [str(host_binary or installation / "imtage-host.exe"), "--data", str(data), "--local-port", str(port)]
    if host_binary:
        command.extend(["--worker",str(installation/"imtage-worker.exe"),"--model-root",str(installation/"models/cl"),
                        "--runtime-dir",str(installation/"runtime-tensorrt"),"--tag-backend","tensorrt-mixed"])
    host = subprocess.Popen(command, cwd=installation)
    report = {}
    def api(path, body=None):
        token = (data / "local-token").read_text().strip()
        req = Request(f"http://127.0.0.1:{port}/v1/" + path,
                      data=json.dumps(body).encode() if body is not None else None,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        with urlopen(req, timeout=30) as resp:
            return json.load(resp)
    def wait_for(read, ready, name):
        samples = []
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            value = read()
            if ready(value):
                if samples:
                    report[name + "_browse_p95_ms"] = round(sorted(samples)[math.ceil(.95*len(samples))-1], 2)
                return value
            start = time.perf_counter()
            api("photos?limit=96")
            samples.append((time.perf_counter() - start) * 1000)
            time.sleep(.08)
        raise TimeoutError(name)
    fixture_verified = False
    try:
        for _ in range(200):
            if host.poll() is not None:
                raise RuntimeError("fixture host exited")
            try:
                state = api("admin/status")
            except OSError:
                time.sleep(.05)
                continue
            assert Path(state["dataDir"]).resolve() == data.resolve()
            fixture_verified = True
            break
        assert fixture_verified
        for name in ["import", "rescan"]:
            start = time.perf_counter()
            job = api("admin/" + name, {"path": str(source), "autoTag": False})["id"]
            task = wait_for(lambda: next(t for t in api("admin/tasks")["items"] if t["id"] == job),
                            lambda t: t["state"] not in ("queued","counting","running"), name)
            assert task["state"] == "completed" and task["failed"] == 0
            report[name] = {"seconds": round(time.perf_counter() - start, 3),
                            "imported": task["imported"], "skipped": task["skipped"]}
        state = api("admin/tagging")
        if not state["clReady"]:
            report["tagging"] = {"unavailable": state["clDetails"]}
            return report
        start = time.perf_counter()
        api("admin/tagging/start", {"sourceId": task["sourceId"]})
        def terminal(t):
            if t["lastError"] or t["session"]["failed"]:
                raise RuntimeError(t["lastError"] or "worker reported failed pictures")
            return t["totals"]["tagged"] == report["import"]["imported"]
        final = wait_for(lambda: api("admin/tagging"), terminal, "tagging")
        report["tagging"] = {"seconds": round(time.perf_counter()-start, 3),
                             "photos": final["totals"]["tagged"], "backend": final["clDetails"]["backend"]}
    finally:
        if fixture_verified:
            api("admin/shutdown", {})
        if host.poll() is None and not fixture_verified:
            host.terminate()
        host.wait(timeout=30)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--baseline-host", type=Path, help="use a previous RTX host with the supplied package runtime")
    args = parser.parse_args()
    args.output_dir.mkdir(exist_ok=False)
    for name in ["baseline", "candidate"]:
        result = run(getattr(args, name).resolve(), args.source.resolve(), args.output_dir / name,
                     args.baseline_host if name == "baseline" else None)
        print(name, result, flush=True)
        (args.output_dir / (name+".json")).write_text(json.dumps(result, indent=2), encoding="utf-8")
