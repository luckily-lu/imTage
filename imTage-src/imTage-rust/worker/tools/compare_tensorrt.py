"""Compare the production imTage tagging worker on one unchanged JPEG/PNG corpus."""
import argparse
from collections import Counter
from contextlib import contextmanager
import json
from pathlib import Path
import statistics
import subprocess
from time import perf_counter

MODES = ("tensorrt-fp32", "tensorrt-mixed")
TRT = "TensorrtExecutionProvider"


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


@contextmanager
def worker(args, mode, label, profile=False):
    prefix = args.output / label
    command = [str(args.worker), "--serve", "--backend", mode,
               "--runtime-dir", str(args.runtime), "--model-root", str(args.model)]
    if profile:
        command += ["--profile-prefix", str(prefix)]
    with prefix.with_suffix(".log").open("wb") as log:
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=log, text=True, encoding="utf-8") as proc:
            try:
                yield proc
                proc.stdin.close()
                if proc.wait() != 0:
                    raise RuntimeError(f"worker failed; see {log.name}")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()


def request(proc, paths):
    proc.stdin.write(json.dumps({"images": [str(p) for p in paths], "selectedOnly": True}) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError(f"worker exited before replying (exit {proc.poll()}); see the run log")
    response = json.loads(line)
    rows = response.get("results", [])
    if len(rows) != len(paths):
        raise RuntimeError(response.get("error", "unexpected batch size"))
    for path, row in zip(paths, rows):
        if row.get("provider") != TRT or "error" in row:
            raise RuntimeError(f"{path}: {row}")
    return rows


def profile_mode(args, mode, paths):
    label = "profile-" + mode
    start = perf_counter()
    with worker(args, mode, label, profile=True) as proc:
        request(proc, paths)
        first = perf_counter() - start
    traces = list(args.output.glob(label + "*.json"))
    if len(traces) != 1:
        raise RuntimeError(f"expected one ORT trace for {mode}: {traces}")
    trace = json.loads(traces[0].read_text(encoding="utf-8"))
    events = Counter((e["args"]["provider"], e["args"].get("op_name", ""))
                     for e in trace if e.get("args", {}).get("provider"))
    if not any(provider == TRT for provider, _ in events):
        raise RuntimeError(f"no TensorRT kernels in {traces[0]}")
    return {"first_batch_seconds_including_startup": first,
            "profiled_ops": {f"{p}/{op}": n for (p, op), n in events.items()}}


def run_pass(args, mode, paths, number):
    labels = {}
    elapsed_batches = []
    with worker(args, mode, f"pass-{number}-{mode}") as proc:
        request(proc, paths[:args.batch])
        start = perf_counter()
        for offset in range(0, len(paths), args.batch):
            batch = paths[offset:offset + args.batch]
            tic = perf_counter()
            rows = request(proc, batch)
            elapsed_batches.append(perf_counter() - tic)
            for path, row in zip(batch, rows):
                labels[str(path.relative_to(args.samples))] = {
                    t["name"]: t["score"] for t in row["tags"] if t["selected"]
                }
        seconds = perf_counter() - start
    return labels, {"mode": mode, "seconds": seconds, "images_per_second": len(paths) / seconds,
                    "batch_seconds": elapsed_batches}


def compare(ref, mixed):
    changes = []
    common_diffs = []
    for path, fp in ref.items():
        mp = mixed[path]
        added = {k: mp[k] for k in sorted(mp.keys() - fp.keys())}
        removed = {k: fp[k] for k in sorted(fp.keys() - mp.keys())}
        if added or removed:
            changes.append({"image": path, "mixed_only": added, "fp32_only": removed})
        common_diffs.extend(abs(mp[k] - fp[k]) for k in fp.keys() & mp.keys())
    adds = sum(len(c["mixed_only"]) for c in changes)
    removes = sum(len(c["fp32_only"]) for c in changes)
    fp_total = sum(map(len, ref.values()))
    union = fp_total + adds
    return {"images": len(ref), "identical_images": len(ref) - len(changes),
            "fp32_selected": fp_total, "mixed_selected": fp_total + adds - removes,
            "mixed_only": adds, "fp32_only": removes,
            "micro_jaccard": (fp_total - removes) / union if union else 1.0,
            "shared_score_mean_absolute_difference": statistics.mean(common_diffs) if common_diffs else None,
            "shared_score_max_absolute_difference": max(common_diffs, default=None),
            "changes": changes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("worker", "runtime", "model", "samples", "output"):
        parser.add_argument("--" + key, type=lambda p: Path(p).resolve(), required=True)
    parser.add_argument("--batch", type=int, choices=range(1, 9), default=8)
    args = parser.parse_args()
    paths = sorted(p for p in args.samples.rglob("*") if p.is_file() and
                   p.suffix.lower() in {".jpg", ".jpeg", ".png"})
    if not paths:
        parser.error("sample directory has no JPEG/PNG files")
    args.output.mkdir(parents=True, exist_ok=False)
    summary = {"samples": str(args.samples), "batch": args.batch, "profiles": {}, "passes": []}
    for mode in MODES:
        print(f"Profiling {mode} on {len(paths[:args.batch])} images", flush=True)
        summary["profiles"][mode] = profile_mode(args, mode, paths[:args.batch])
        print(summary["profiles"][mode], flush=True)
    labels = {}
    for number, mode in enumerate((*MODES, *reversed(MODES)), start=1):
        current, run = run_pass(args, mode, paths, number)
        if mode in labels:
            run["repeat_label_changes"] = sum(current[p].keys() != labels[mode][p].keys() for p in current)
        else:
            labels[mode] = current
            save(args.output / (mode + "-tags.json"), current)
        summary["passes"].append(run)
        print(f"Pass {number}: {mode} {run['images_per_second']:.2f} images/s", flush=True)
    diff = compare(*(labels[m] for m in MODES))
    save(args.output / "tag-differences.json", diff.pop("changes"))
    summary["comparison"] = diff
    summary["mean_images_per_second"] = {
        m: 2 * len(paths) / sum(r["seconds"] for r in summary["passes"] if r["mode"] == m)
        for m in MODES
    }
    summary["speedup"] = summary["mean_images_per_second"][MODES[1]] / summary["mean_images_per_second"][MODES[0]]
    save(args.output / "summary.json", summary)
    print(json.dumps(diff, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
