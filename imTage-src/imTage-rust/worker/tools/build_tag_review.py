"""Create a standalone, offline, four-backend manual precision review."""
import argparse
import base64
import csv
import hashlib
import json
import random
import secrets
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

BACKENDS = (
    ("cuda", "CUDA", "CUDAExecutionProvider"),
    ("directml-nvidia", "DirectML", "DmlExecutionProvider"),
    ("tensorrt-mixed", "TensorRT 混合精度", "TensorrtExecutionProvider"),
    ("tensorrt-fp32", "TensorRT FP32", "TensorrtExecutionProvider"),
)


def infer(worker, model, runtime, mode, provider, paths):
    batches = [paths[i:i + 8] for i in range(0, len(paths), 8)]
    requests = "".join(json.dumps({"images": [str(p) for p in batch], "selectedOnly": True}) + "\n"
                       for batch in batches)
    with tempfile.TemporaryDirectory(prefix="imtage-review-") as directory:
        prefix = Path(directory) / "profile"
        run = subprocess.run([worker, "--model-root", model, "--runtime-dir", runtime, "--backend",
                              mode, "--serve", "--profile-prefix", prefix], input=requests,
                             text=True, encoding="utf-8", errors="replace", capture_output=True,
                             timeout=900)
        if run.returncode:
            raise RuntimeError(f"{mode}: {run.stderr[-3000:]}")
        replies = [json.loads(line) for line in run.stdout.splitlines()]
        if len(replies) != len(batches):
            raise RuntimeError(f"{mode}: incomplete response")
        outputs = []
        for reply, batch in zip(replies, batches):
            rows = reply.get("results", [])
            if len(rows) != len(batch):
                raise RuntimeError(f"{mode}: {reply.get('error', 'incomplete batch')} {run.stderr[-1000:]}")
            for path, row in zip(batch, rows):
                if row.get("provider") != provider or "tags" not in row:
                    raise RuntimeError(f"{mode}, {path.name}: {row.get('error', 'unexpected provider')}")
                outputs.append([t for t in row["tags"] if t["selected"]])
        events = Counter()
        for trace in Path(directory).glob("profile*.json"):
            for event in json.loads(trace.read_text(encoding="utf-8")):
                ep = event.get("args", {}).get("provider")
                if ep:
                    events[ep] += 1
        if events[provider] == 0:
            raise RuntimeError(f"{mode}: no {provider} kernels in ORT trace")
    return outputs, dict(events)


def collect(args):
    pool = sorted(p for p in args.samples.rglob("*") if p.is_file()
                  and p.suffix.lower() in {".jpeg", ".jpg", ".png"})
    if len(pool) < 20:
        raise ValueError("at least 20 sample images are required")
    paths = random.Random(args.seed).sample(pool, 20)
    with args.dictionary.open(encoding="utf-8-sig", newline="") as f:
        translations = {int(row["cl_index"]): row["zh"] for row in csv.DictReader(f)}
    images = []
    for path in paths:
        data = path.read_bytes()
        mime = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
        images.append({"name": str(path.relative_to(args.samples)), "sha256": hashlib.sha256(data).hexdigest(),
                       "src": f"data:{mime};base64," + base64.b64encode(data).decode(), "tags": {}})
    modes = []
    for (key, label, ep), runtime in zip(BACKENDS, (args.cuda, args.directml, args.trt, args.trt)):
        print(f"{key}: running on {len(paths)} images", flush=True)
        results, events = infer(args.worker, args.model, runtime, key, ep, paths)
        modes.append({"key": key, "name": label, "provider": ep, "events": events})
        for im, tags in zip(images, results):
            for t in tags:
                idx = t["index"]
                item = im["tags"].setdefault(idx, {"id": idx, "en": t["name"], "zh": translations.get(idx, ""),
                    "category": t["category"], "scores": {}})
                item["scores"][key] = t["score"]
        print(f"{key}: {sum(map(len, results))} selected, profile {events}", flush=True)
    for im in images:
        im["tags"] = sorted(im["tags"].values(), key=lambda t: (t["category"], t["en"].casefold(), t["id"]))
    digest = hashlib.sha256()
    for im in images:
        digest.update(json.dumps([im["name"], im["sha256"], im["tags"]], sort_keys=True).encode())
    return {"id": digest.hexdigest(), "seed": str(args.seed), "pool": len(pool),
            "modes": modes, "images": images}


def render(dataset, destination):
    template = Path(__file__).with_name("tag_review.html").read_text(encoding="utf-8")
    payload = json.dumps(dataset, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    assert template.count("__IMTAGE_DATA__") == 1
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("x", encoding="utf-8") as out:
        out.write(template.replace("__IMTAGE_DATA__", payload))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("worker", "model", "samples", "dictionary", "cuda", "directml", "trt", "output"):
        parser.add_argument("--" + name, type=lambda p: Path(p).resolve(), required=True)
    parser.add_argument("--seed", type=int, default=None)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("choose a new HTML output path")
    if args.seed is None:
        args.seed = secrets.randbits(53)
    print(f"seed: {args.seed}", flush=True)
    render(collect(args), args.output)
    print(args.output)


if __name__ == "__main__":
    main()
