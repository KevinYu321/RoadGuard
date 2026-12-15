"""Offline regression evaluator for RoadGuard traffic-light detection.

Run the same detection path used by ``/detect`` on a folder of saved frames and
write both detailed JSON and compact CSV results. This tool deliberately uses
only the project's existing dependencies.

Optional annotation JSON format (all entries in ``frames`` are evaluated):

{
  "frames": {
    "frame_000030000ms.png": {
      "targets": [
        {"bbox": [948, 541, 36, 18], "role": "ego"}
      ]
    },
    "frame_000045000ms.png": {"targets": []}
  }
}

``bbox`` is ``[x, y, width, height]`` in source-image pixels. The evaluator
matches detections to any labelled target using --iou (default 0.30), then
reports TP/FP/FN, precision and recall. Roles are preserved in JSON for later
analysis, but are not used as a filter so the same labels can measure all
traffic-light recall first.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import time
from pathlib import Path
from typing import Any

import cv2

import server


ROOT = Path(__file__).resolve().parent
FRAME_TIME_RE = re.compile(r"frame_(\d+)ms", re.IGNORECASE)
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def timestamp_s(path: Path) -> float | None:
    """Extract the project frame timestamp from names such as frame_000030000ms.png."""
    match = FRAME_TIME_RE.search(path.name)
    return int(match.group(1)) / 1000 if match else None


def iou_xywh(a: list[float], b: list[float]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    left, top = max(ax, bx), max(ay, by)
    right, bottom = min(ax + aw, bx + bw), min(ay + ah, by + bh)
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    union = aw * ah + bw * bh - intersection
    return intersection / union if union > 0 else 0.0


def load_annotations(path: Path | None) -> dict[str, list[dict[str, Any]]]:
    if path is None:
        return {}
    raw = json.loads(path.read_text(encoding="utf-8"))
    frames = raw.get("frames", raw) if isinstance(raw, dict) else raw
    if not isinstance(frames, dict):
        raise ValueError("annotation JSON must be an object keyed by frame filename, or contain a 'frames' object")
    parsed: dict[str, list[dict[str, Any]]] = {}
    for filename, value in frames.items():
        targets = value.get("targets", []) if isinstance(value, dict) else value
        if not isinstance(targets, list):
            raise ValueError(f"annotation targets for {filename} must be a list")
        for target in targets:
            bbox = target.get("bbox") if isinstance(target, dict) else None
            if not isinstance(bbox, list) or len(bbox) != 4:
                raise ValueError(f"annotation target for {filename} needs bbox [x, y, width, height]")
        parsed[str(filename)] = targets
    return parsed


def score_frame(detections: list[dict[str, float]], targets: list[dict[str, Any]], threshold: float) -> dict[str, int]:
    """Greedily match high-confidence detections to labelled targets."""
    used_targets: set[int] = set()
    true_positive = 0
    false_positive = 0
    for detection in sorted(detections, key=lambda item: item["confidence"], reverse=True):
        box = [detection["x"], detection["y"], detection["w"], detection["h"]]
        match_index = next(
            (
                index
                for index, target in enumerate(targets)
                if index not in used_targets and iou_xywh(box, [float(v) for v in target["bbox"]]) >= threshold
            ),
            None,
        )
        if match_index is None:
            false_positive += 1
        else:
            used_targets.add(match_index)
            true_positive += 1
    return {"tp": true_positive, "fp": false_positive, "fn": len(targets) - len(used_targets)}


def evaluate(args: argparse.Namespace) -> dict[str, Any]:
    frames_dir = Path(args.frames).expanduser().resolve()
    if not frames_dir.is_dir():
        raise FileNotFoundError(f"Frame directory does not exist: {frames_dir}")
    paths = sorted(path for path in frames_dir.iterdir() if path.suffix.lower() in IMAGE_SUFFIXES)
    if args.limit:
        paths = paths[: args.limit]
    if not paths:
        raise ValueError(f"No supported image files in {frames_dir}")

    annotations = load_annotations(Path(args.annotations).expanduser().resolve() if args.annotations else None)
    warmup_ms: float | None = None
    if args.warmup:
        warmup_image = cv2.imread(str(paths[0]))
        if warmup_image is None:
            raise ValueError(f"Unable to read warm-up image: {paths[0]}")
        started = time.perf_counter()
        server.detect_scene(warmup_image)
        warmup_ms = round((time.perf_counter() - started) * 1000, 1)
        print(f"Warm-up: {warmup_ms:.1f} ms (not included in frame metrics)")

    results: list[dict[str, Any]] = []
    totals = {"tp": 0, "fp": 0, "fn": 0}
    annotated_frames = 0
    for index, path in enumerate(paths, start=1):
        image = cv2.imread(str(path))
        if image is None:
            raise ValueError(f"Unable to read image: {path}")
        started = time.perf_counter()
        lights, _vehicles, strategy = server.detect_scene(image)
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        record: dict[str, Any] = {
            "file": path.name,
            "timestamp_s": timestamp_s(path),
            "lights": lights,
            "light_count": len(lights),
            "strategy": strategy,
            "inference_ms": elapsed_ms,
        }
        if path.name in annotations:
            metrics = score_frame(lights, annotations[path.name], args.iou)
            record["annotation"] = {"target_count": len(annotations[path.name]), **metrics}
            annotated_frames += 1
            for key in totals:
                totals[key] += metrics[key]
        results.append(record)
        print(f"[{index}/{len(paths)}] {path.name}: {len(lights)} lights, {elapsed_ms:.1f} ms ({strategy})")

    detected_frames = sum(record["light_count"] > 0 for record in results)
    summary: dict[str, Any] = {
        "frames": len(results),
        "frames_with_detection": detected_frames,
        "detection_frame_rate": round(detected_frames / len(results), 4),
        "mean_inference_ms": round(sum(record["inference_ms"] for record in results) / len(results), 2),
        "warmup_ms": warmup_ms,
        "annotations": {"frames": annotated_frames, "iou_threshold": args.iou},
    }
    if annotated_frames:
        precision_denominator = totals["tp"] + totals["fp"]
        recall_denominator = totals["tp"] + totals["fn"]
        summary["metrics"] = {
            **totals,
            "precision": round(totals["tp"] / precision_denominator, 4) if precision_denominator else None,
            "recall": round(totals["tp"] / recall_denominator, 4) if recall_denominator else None,
        }
    return {"summary": summary, "frames": results}


def write_results(report: dict[str, Any], json_path: Path, csv_path: Path) -> None:
    json_path.parent.mkdir(parents=True, exist_ok=True)
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    with csv_path.open("w", newline="", encoding="utf-8-sig") as handle:
        fieldnames = ["file", "timestamp_s", "light_count", "strategy", "inference_ms", "tp", "fp", "fn"]
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for record in report["frames"]:
            annotation = record.get("annotation", {})
            writer.writerow({key: record.get(key, annotation.get(key)) for key in fieldnames})


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evaluate RoadGuard traffic-light detections on saved image frames.")
    parser.add_argument("--frames", default=str(ROOT / "dashvideo_frames"), help="Folder containing saved image frames")
    parser.add_argument("--json-out", default=str(ROOT / "traffic_evaluation.json"), help="Detailed JSON output path")
    parser.add_argument("--csv-out", default=str(ROOT / "traffic_evaluation.csv"), help="Per-frame CSV output path")
    parser.add_argument("--annotations", help="Optional annotation JSON; see this file's module docstring")
    parser.add_argument("--iou", type=float, default=0.30, help="IoU required to match a labelled target (default: 0.30)")
    parser.add_argument("--limit", type=int, help="Evaluate only the first N sorted frames")
    parser.add_argument(
        "--warmup",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Warm up the model once before recording metrics (default: enabled)",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not 0 < args.iou <= 1:
        raise SystemExit("--iou must be greater than 0 and at most 1")
    report = evaluate(args)
    json_path = Path(args.json_out).expanduser().resolve()
    csv_path = Path(args.csv_out).expanduser().resolve()
    write_results(report, json_path, csv_path)
    print("\nSummary:", json.dumps(report["summary"], ensure_ascii=False))
    print(f"JSON: {json_path}\nCSV:  {csv_path}")


if __name__ == "__main__":
    main()
