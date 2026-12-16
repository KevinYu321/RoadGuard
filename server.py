"""Local RoadGuard server: static UI plus latest-frame YOLO traffic-light detection."""
from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
import cv2
import numpy as np
import torch
from flask import Flask, jsonify, request, send_file, send_from_directory
from ultralytics import YOLO
from lane_detector import LaneDetector
from geometry import measure as measure_geometry, scale_check
from stop_line import measure_stop_line
from signal_color import measure_signal_color
from vision_speed import VisualSpeedEstimator

ROOT = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=str(ROOT), static_url_path="")
model: YOLO | None = None
model_error: str | None = None
model_warmed = False
model_warmup_ms: float | None = None
model_warmup_error: str | None = None
warmup_lock = threading.Lock()
TRAFFIC_ENGINE = ROOT / "models" / "traffic_yolo11s_960_fp16.engine"
TRAFFIC_WEIGHTS = "yolo11s.pt"
lane_detector = LaneDetector()
speed_estimators: dict[str, VisualSpeedEstimator] = {}
speed_estimators_lock = threading.Lock()
TRAFFIC_CONF = 0.12
TRAFFIC_IOU = 0.45
BUILD_ID = "traffic-pipeline-2026-12-15-driver"
selected_video: Path | None = None


@app.before_request
def request_started() -> None:
    """Make local UI-to-server traffic visible in the server terminal."""
    if request.path in {"/", "/health", "/warmup", "/detect"}:
        print(f"[RoadGuard {BUILD_ID}] --> {request.method} {request.path}", flush=True)


@app.after_request
def request_finished(response):
    if request.path in {"/", "/health", "/warmup", "/detect"}:
        print(f"[RoadGuard {BUILD_ID}] <-- {request.method} {request.path} {response.status_code}", flush=True)
    return response


def warm_model() -> float:
    """Load the detector and compile/create its first TensorRT execution context once."""
    global model_warmed, model_warmup_error, model_warmup_ms
    if model_warmed and model_warmup_ms is not None:
        return model_warmup_ms

    started = time.perf_counter()
    try:
        # TensorRT engines in this project have a fixed 960x960 input. A black
        # frame is sufficient to make TensorRT create its execution context;
        # no user frame is retained or sent anywhere.
        warmup_frame = np.zeros((960, 960, 3), dtype=np.uint8)
        get_model()(warmup_frame, imgsz=960, conf=TRAFFIC_CONF, classes=[9], device=0,
                    half=True, verbose=False)
        model_warmup_ms = round((time.perf_counter() - started) * 1000, 1)
        model_warmed = True
        model_warmup_error = None
        return model_warmup_ms
    except Exception as exc:
        model_warmup_error = str(exc)
        raise

def get_model() -> YOLO:
    global model, model_error
    if model is None and model_error is None:
        try:
            if not torch.cuda.is_available():
                raise RuntimeError("CUDA GPU unavailable; run this project from the Conda CUDA environment.")
            # Prefer TensorRT FP16 engine; PyTorch CUDA is a usable fallback before it is built.
            model = YOLO(str(TRAFFIC_ENGINE) if TRAFFIC_ENGINE.exists() else TRAFFIC_WEIGHTS)
        except Exception as exc:
            model_error = str(exc)
            raise
    if model is None:
        raise RuntimeError(model_error or "Unable to initialise YOLO")
    return model

def _traffic_candidates(
    image: np.ndarray, offset_x: int = 0, offset_y: int = 0, source: str = "tile"
) -> list[dict[str, float]]:
    """Run one high-resolution traffic-light pass and translate boxes to full-image pixels."""
    result = get_model()(image, imgsz=960, conf=TRAFFIC_CONF, classes=[9], device=0,
                          half=True, verbose=False)[0]
    output = []
    for box in result.boxes:
        x1, y1, x2, y2 = (float(v) for v in box.xyxy[0].tolist())
        output.append({"x": x1 + offset_x, "y": y1 + offset_y, "w": x2-x1, "h": y2-y1,
                       "confidence": float(box.conf[0]), "source": source})
    return output

def _dedupe_traffic(candidates: list[dict[str, float]]) -> list[dict[str, float]]:
    if not candidates:
        return []
    boxes = [[item["x"], item["y"], item["w"], item["h"]] for item in candidates]
    scores = [item["confidence"] for item in candidates]
    kept = cv2.dnn.NMSBoxes(boxes, scores, TRAFFIC_CONF, TRAFFIC_IOU)
    return [candidates[int(i)] for i in np.asarray(kept).reshape(-1)] if len(kept) else []


def _needs_zoom(candidates: list[dict[str, float]]) -> bool:
    """Decide whether the global pass leaves a small/weak-light blind spot.

    A horizontal traffic light can be 36 px wide but only 18 px high, so using
    its largest dimension misses the exact distant-light case we need to zoom.
    This rule uses short side, area and confidence instead of a fixed image ROI.
    """
    if not candidates:
        return True
    for item in candidates:
        short_side = min(item["w"], item["h"])
        area = item["w"] * item["h"]
        if short_side < 24 or area < 900 or item["confidence"] < 0.30:
            return True
    # One global candidate may be a cross-street light while a smaller control
    # light was missed. Cover all positions with tiles in that sparse case.
    return len(candidates) < 2


def _tile_origins(image: np.ndarray, candidates: list[dict[str, float]]) -> list[tuple[int, int]]:
    """Return overlapping, image-wide tiles; use candidate position to skip unrelated tiles."""
    height, width = image.shape[:2]
    tile_w, tile_h = max(1, int(width * .60)), max(1, int(height * .60))
    origins = [(x, y) for y in (0, max(0, height - tile_h)) for x in (0, max(0, width - tile_w))]
    if not candidates or len(candidates) < 2:
        return origins

    # For a known small candidate, run every overlapping tile that contains its
    # centre. It remains location agnostic and overlapping tiles handle seams.
    selected: list[tuple[int, int]] = []
    for item in candidates:
        if min(item["w"], item["h"]) >= 24 and item["w"] * item["h"] >= 900 and item["confidence"] >= 0.30:
            continue
        cx, cy = item["x"] + item["w"] / 2, item["y"] + item["h"] / 2
        for x, y in origins:
            if x <= cx <= x + tile_w and y <= cy <= y + tile_h and (x, y) not in selected:
                selected.append((x, y))
    return selected or origins


def detect_small_traffic_lights(image: np.ndarray, initial: list[dict[str, float]]) -> tuple[list[dict[str, float]], str]:
    """Detect lights globally, then zoom with overlapping tiles when lights are absent/tiny.

    Tiling preserves global coverage and avoids assuming that a traffic light stays
    in a fixed region of the dashcam frame. Each tile is upscaled to the same model
    input size, making distant lights materially larger to the detector.
    """
    candidates = list(initial)
    if not _needs_zoom(candidates):
        return _dedupe_traffic(candidates), "full-frame"
    height, width = image.shape[:2]
    tile_w, tile_h = max(1, int(width * .60)), max(1, int(height * .60))
    origins = _tile_origins(image, candidates)
    for x, y in origins:
        candidates.extend(_traffic_candidates(image[y:y+tile_h, x:x+tile_w], x, y, source="tile"))
    return _dedupe_traffic(candidates), f"full-frame+{len(origins)}-tiles"

def detect_scene(image: np.ndarray) -> tuple[list[dict[str, float]], list[dict[str, float]], str]:
    """One full-frame pass returns vehicles and initial lights; tiles only refine small lights."""
    result = get_model()(image, imgsz=960, conf=TRAFFIC_CONF, classes=[2, 3, 5, 7, 9],
                         device=0, half=True, verbose=False)[0]
    lights, vehicles = [], []
    for box in result.boxes:
        x1, y1, x2, y2 = (float(v) for v in box.xyxy[0].tolist())
        cls = int(box.cls[0])
        item = {"x": x1, "y": y1, "w": x2-x1, "h": y2-y1,
                "confidence": float(box.conf[0]), "source": "full"}
        if cls == 9:
            lights.append(item)
        elif item["confidence"] >= 0.25:
            item.update({"class_id": cls, "label": result.names[cls]})
            vehicles.append(item)
    lights, strategy = detect_small_traffic_lights(image, lights)
    return lights, vehicles, strategy

@app.get("/debug/")
def debug_mode():
    return send_from_directory(ROOT, "index.html")


@app.get("/")
@app.get("/user/")
def user_mode():
    """The simplified driver-facing UI, styled from my-electron-app."""
    return send_from_directory(ROOT / "my-electron-app", "index.html")


@app.post("/video-source")
def set_video_source():
    """Set the shared desktop video source selected through Electron."""
    global selected_video
    payload = request.get_json(silent=True) or {}
    if payload.get("sample") is True:
        selected_video = None
        return jsonify({"source": "/media/current", "name": "dashvideo.mp4"})
    raw_path = payload.get("path")
    if not isinstance(raw_path, str) or not raw_path:
        return jsonify({"error": "需要影片 path"}), 400
    candidate = Path(raw_path).expanduser().resolve()
    if not candidate.is_file() or candidate.suffix.lower() not in {".mp4", ".mov", ".mkv", ".avi", ".webm"}:
        return jsonify({"error": "不是可讀取的影片檔"}), 400
    selected_video = candidate
    return jsonify({"source": "/media/current", "name": candidate.name})


@app.get("/media/current")
def current_video():
    """Serve the one shared video chosen by Electron, or the project sample."""
    source = selected_video or ROOT / "dashvideo.mp4"
    if not source.is_file():
        return jsonify({"error": "找不到共享影片"}), 404
    response = send_file(source, conditional=True)
    response.headers["Cache-Control"] = "no-store"
    return response

@app.get("/health")
def health():
    return jsonify({"ready": model_warmed, "loaded": model is not None,
                    "warming": warmup_lock.locked(), "warmup_ms": model_warmup_ms,
                    "error": model_error or model_warmup_error, "cuda": torch.cuda.is_available(),
                    "engine": TRAFFIC_ENGINE.exists(), "build": BUILD_ID})


@app.post("/warmup")
def warmup():
    """Explicitly warm TensorRT before the UI starts sending timestamped frames."""
    if not warmup_lock.acquire(blocking=False):
        return jsonify({"ready": model_warmed, "warming": True, "warmup_ms": model_warmup_ms}), 409
    try:
        elapsed = warm_model()
        return jsonify({"ready": True, "warming": False, "warmup_ms": elapsed,
                        "engine": TRAFFIC_ENGINE.exists(), "build": BUILD_ID})
    except Exception as exc:
        return jsonify({"ready": False, "warming": False, "error": f"Model unavailable: {exc}"}), 503
    finally:
        warmup_lock.release()

@app.post("/detect")
def detect():
    """Detect COCO class 9 (traffic light) in one JPEG; never stores images."""
    if "frame" not in request.files:
        return jsonify({"error": "Missing frame"}), 400
    image = cv2.imdecode(np.frombuffer(request.files["frame"].read(), np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return jsonify({"error": "Invalid image"}), 400
    started = time.perf_counter()
    try:
        boxes, vehicles, strategy = detect_scene(image)
    except Exception as exc:
        return jsonify({"error": f"Model unavailable: {exc}"}), 503
    detections = [{**box, "color": measure_signal_color(image, box)} for box in boxes]
    result = {"detections": detections, "vehicles": vehicles, "strategy": strategy,
              "frame_width": int(image.shape[1]), "frame_height": int(image.shape[0]),
              "warmed": model_warmed, "build": BUILD_ID,
              "inference_ms": round((time.perf_counter()-started)*1000, 1)}
    road_calibration = request.form.get("road_calibration")
    if road_calibration:
        try:
            calibration = json.loads(road_calibration)
            if not isinstance(calibration, dict) or not isinstance(calibration.get("ground_correspondences"), list):
                raise ValueError("Invalid road calibration")
            result["stop_line"] = measure_stop_line(image, calibration, vehicles)
        except (ValueError, TypeError, cv2.error, np.linalg.LinAlgError):
            result["stop_line"] = {"valid": False, "reason": "道路校正無效"}
    return jsonify(result)

@app.post("/vehicle-detect")
def vehicle_detect():
    """Detect road vehicles; callers send boxes to /geometry/measure for metric ranging."""
    if "frame" not in request.files:
        return jsonify({"error": "Missing frame"}), 400
    image = cv2.imdecode(np.frombuffer(request.files["frame"].read(), np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return jsonify({"error": "Invalid image"}), 400
    started = time.perf_counter()
    try:
        # COCO: car, motorcycle, bus, truck. Geometry uses the bbox bottom-centre.
        result = get_model()(image, imgsz=960, conf=0.25, classes=[2, 3, 5, 7], device=0,
                              half=True, verbose=False)[0]
    except Exception as exc:
        return jsonify({"error": f"Model unavailable: {exc}"}), 503
    names = result.names
    vehicles = []
    for box in result.boxes:
        x1, y1, x2, y2 = (float(v) for v in box.xyxy[0].tolist())
        cls = int(box.cls[0])
        vehicles.append({"x": x1, "y": y1, "w": x2-x1, "h": y2-y1,
                         "confidence": float(box.conf[0]), "class_id": cls, "label": names[cls]})
    return jsonify({"vehicles": vehicles, "inference_ms": round((time.perf_counter()-started)*1000, 1)})

@app.post("/lane-detect")
def lane_detect():
    """Return lane geometry for one frame; YOLOP ONNX or Canny/Hough fallback."""
    if "frame" not in request.files:
        return jsonify({"error": "Missing frame"}), 400
    image = cv2.imdecode(np.frombuffer(request.files["frame"].read(), np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return jsonify({"error": "Invalid image"}), 400
    return jsonify(lane_detector.detect(image))

@app.post("/geometry/measure")
def geometry_measure():
    """Measure calibrated road-plane distance to a stop line and supplied vehicle boxes."""
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("calibration"), dict):
        return jsonify({"error": "需要 calibration 物件"}), 400
    return jsonify(measure_geometry(payload["calibration"], payload.get("stop_line"), payload.get("vehicles"),
                                    payload.get("ego_lane_polygon"), ego_path_origin=payload.get("ego_path_origin")))

@app.post("/speed-estimate")
def speed_estimate():
    """Estimate self speed from consecutive camera frames and client video timestamps."""
    if "frame" not in request.files or "calibration" not in request.form or "timestamp_s" not in request.form:
        return jsonify({"error": "需要 frame、calibration、timestamp_s"}), 400
    try:
        import json
        calibration = json.loads(request.form["calibration"])
        timestamp_s = float(request.form["timestamp_s"])
        road_polygon = json.loads(request.form.get("road_polygon", "[]"))
        dynamic_boxes = json.loads(request.form.get("dynamic_boxes", "[]"))
        if not isinstance(road_polygon, list):
            raise ValueError("road_polygon must be a list")
        if not isinstance(dynamic_boxes, list):
            raise ValueError("dynamic_boxes must be a list")
    except (ValueError, TypeError):
        return jsonify({"error": "calibration、timestamp_s、road_polygon 或 dynamic_boxes 格式錯誤"}), 400
    image = cv2.imdecode(np.frombuffer(request.files["frame"].read(), np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return jsonify({"error": "Invalid image"}), 400
    # A browser session receives its own history.  This avoids a frame from a
    # second window or a newly selected video being compared with the previous
    # window's frame.
    session_id = request.form.get("session_id", "default")[:128]
    with speed_estimators_lock:
        estimator = speed_estimators.setdefault(session_id, VisualSpeedEstimator())
    if request.form.get("reset") == "true":
        estimator.reset()
    output = estimator.estimate(image, timestamp_s, calibration,
                                dynamic_boxes=dynamic_boxes, road_polygon=road_polygon,
                                incremental=request.form.get("incremental") == "true")
    if not output.get("pending"):
        output["scale_check"] = scale_check(calibration)
    return jsonify(output)

if __name__ == "__main__":
    # Use the conventional local development port; advanced users may override it.
    port = int(os.environ.get("ROADGUARD_PORT", "8000"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False)
