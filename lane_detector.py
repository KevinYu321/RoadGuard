"""Lane-departure primitives with an optional YOLOP ONNX lane-segmentation backend.

Put a YOLOP ONNX export at ``models/yolop-640-384.onnx`` (or set
``ROADGUARD_YOLOP_ONNX``) to select the neural lane segmentation path. Until
then, a fast Canny/Hough fallback keeps the demo usable without a second model
download. Both return the same JSON-safe result.
"""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Any
import cv2
import numpy as np


class LaneDetector:
    # The installed OpenCV build has no CUDA DNN device, so YOLOP takes about
    # 250 ms on CPU.  A road mask changes slowly compared with 10 FPS optical
    # flow; sharing it for this short interval prevents lane and speed API
    # calls from serialising behind repeated segmentation inference.
    MASK_CACHE_SECONDS = .50

    def __init__(self) -> None:
        # Keep YOLOP opt-in.  The 640x640 file may remain in models for
        # experiments, but the default RoadGuard path is the proven
        # Canny/Hough fallback unless the user explicitly supplies an ONNX
        # model through ROADGUARD_YOLOP_ONNX.
        requested = Path(os.getenv("ROADGUARD_YOLOP_ONNX", "models/yolop-640-384.onnx"))
        self.net: cv2.dnn.Net | None = None
        self.backend = "opencv-fallback"
        self._lock = threading.Lock()
        self._last_masks: tuple[np.ndarray | None, np.ndarray | None] = (None, None)
        self._last_mask_at = 0.0
        self._last_shape: tuple[int, int] | None = None
        if requested.is_file():
            try:
                self.net = cv2.dnn.readNetFromONNX(str(requested))
                if cv2.cuda.getCudaEnabledDeviceCount() > 0:
                    self.net.setPreferableBackend(cv2.dnn.DNN_BACKEND_CUDA)
                    self.net.setPreferableTarget(cv2.dnn.DNN_TARGET_CUDA_FP16)
                self.backend = "yolop-onnx"
            except cv2.error:
                self.net = None

    def detect(self, image: np.ndarray) -> dict[str, Any]:
        _, lane_mask = self._yolop_masks(image) if self.net is not None else (None, None)
        return self._geometry(image, lane_mask)

    def drivable_mask(self, image: np.ndarray) -> tuple[np.ndarray | None, str]:
        """Return YOLOP's drive-area segmentation mask for speed tracking."""
        if self.net is None:
            return None, self.backend
        drive, _ = self._yolop_masks(image)
        return drive, self.backend

    @staticmethod
    def _segmentation_mask(output: np.ndarray, width: int, height: int) -> np.ndarray:
        data = output[0]
        if data.shape[0] > 1:
            mask = np.argmax(data, axis=0).astype(np.uint8)
        else:
            mask = (data[0] > 0.5).astype(np.uint8)
        return cv2.resize(mask, (width, height), interpolation=cv2.INTER_NEAREST)

    def _yolop_masks(self, image: np.ndarray) -> tuple[np.ndarray | None, np.ndarray | None]:
        """Extract YOLOP drive-area and lane-line branches from common ONNX layouts.

        Official YOLOP ONNX exports name the heads ``drive_area_seg`` and
        ``lane_line_seg``.  Older exports lose those names, so their two
        segmentation tensors are interpreted in the documented order: drive
        area first, lane line second.
        """
        now = time.monotonic()
        shape = image.shape[:2]
        if self._last_shape == shape and now - self._last_mask_at < self.MASK_CACHE_SECONDS:
            return self._last_masks
        try:
            # Official YOLOP is 640x640 and expects ImageNet-normalised RGB.
            # This remains compatible with exports that expose dynamic input.
            resized = cv2.resize(image, (640, 640), interpolation=cv2.INTER_LINEAR)
            rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            rgb = (rgb - np.array([.485, .456, .406], np.float32)) / np.array([.229, .224, .225], np.float32)
            blob = np.transpose(rgb, (2, 0, 1))[None]
            assert self.net is not None
            with self._lock:
                # Another Flask request can finish inference while this caller
                # waits on the lock.  Recheck inside the lock so it uses that
                # result instead of immediately launching a duplicate pass.
                if self._last_shape == shape and time.monotonic() - self._last_mask_at < self.MASK_CACHE_SECONDS:
                    return self._last_masks
                self.net.setInput(blob)
                names = self.net.getUnconnectedOutLayersNames()
                outputs = self.net.forward(names)
            pairs = [(str(name).lower(), output) for name, output in zip(names, outputs)
                     if output.ndim == 4 and output.shape[-2] > 32 and output.shape[-1] > 32]
            drive_out = next((output for name, output in pairs if "drive" in name or "area" in name), None)
            lane_out = next((output for name, output in pairs if "lane" in name or "line" in name), None)
            if drive_out is None and len(pairs) >= 2:
                drive_out, lane_out = pairs[0][1], pairs[1][1]
            drive = self._segmentation_mask(drive_out, image.shape[1], image.shape[0]) if drive_out is not None else None
            lane = self._segmentation_mask(lane_out, image.shape[1], image.shape[0]) if lane_out is not None else None
            # Reject isolated speckles before using the drive mask as a speed ROI.
            if drive is not None:
                drive = cv2.morphologyEx(drive, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
            self._last_masks, self._last_mask_at, self._last_shape = (drive, lane), time.monotonic(), shape
            return drive, lane
        except (cv2.error, AssertionError, IndexError):
            return None, None

    def _geometry(self, image: np.ndarray, lane_mask: np.ndarray | None) -> dict[str, Any]:
        height, width = image.shape[:2]
        roi = np.array([(int(width*.07), height), (int(width*.42), int(height*.55)),
                        (int(width*.58), int(height*.55)), (int(width*.93), height)], np.int32)
        if lane_mask is None:
            hls = cv2.cvtColor(image, cv2.COLOR_BGR2HLS)
            white = cv2.inRange(hls, np.array([0, 150, 0]), np.array([180, 255, 255]))
            yellow = cv2.inRange(hls, np.array([12, 70, 65]), np.array([42, 220, 255]))
            edges = cv2.Canny(cv2.bitwise_or(white, yellow), 50, 150)
        else:
            edges = cv2.Canny((lane_mask.astype(np.uint8) * 255), 40, 120)
        roi_mask = np.zeros_like(edges)
        cv2.fillPoly(roi_mask, [roi], 255)
        lines = cv2.HoughLinesP(cv2.bitwise_and(edges, roi_mask), 1, np.pi/180, 28,
                                minLineLength=max(18, width//30), maxLineGap=max(20, width//18))
        left: list[tuple[float, float]] = []
        right: list[tuple[float, float]] = []
        if lines is not None:
            # HoughLinesP is commonly (N, 1, 4), but some OpenCV builds
            # return (N, 4).  Indexing [:, 0] on the latter produces scalar
            # int32 values, which caused the unpacking TypeError.
            for x1, y1, x2, y2 in self._segments(lines):
                if x2 == x1:
                    continue
                slope = (y2-y1)/(x2-x1)
                if abs(slope) < .28 or abs(slope) > 4.5:
                    continue
                (left if slope < 0 else right).extend([(float(x1), float(y1)), (float(x2), float(y2))])
        y_top, y_bottom = int(height*.60), int(height*.94)
        left_line = self._fit(left, y_top, y_bottom)
        right_line = self._fit(right, y_top, y_bottom)
        result: dict[str, Any] = {"backend": self.backend, "left": left_line, "right": right_line,
                                  "lane_polygon": [], "offset": None, "confidence": 0.0, "status": "unknown"}
        if left_line and right_line:
            left_bottom, right_bottom = left_line[1][0], right_line[1][0]
            lane_width = right_bottom-left_bottom
            if lane_width > width*.12:
                center = (left_bottom+right_bottom)/2
                offset = (width/2-center)/(lane_width/2)
                result.update({"offset": round(float(offset), 3), "confidence": round(min(1.0, (len(left)+len(right))/20), 2),
                               "lane_polygon": [left_line[0], right_line[0], right_line[1], left_line[1]],
                               "status": "departure" if abs(offset) >= .42 else "safe"})
        return result

    @staticmethod
    def _segments(lines: np.ndarray) -> np.ndarray:
        """Normalise HoughLinesP output to rows of ``[x1, y1, x2, y2]``."""
        values = np.asarray(lines)
        if values.size == 0 or values.size % 4:
            return np.empty((0, 4), dtype=np.int32)
        return values.reshape(-1, 4)

    @staticmethod
    def _fit(points: list[tuple[float, float]], y_top: int, y_bottom: int) -> list[list[int]]:
        if len(points) < 4:
            return []
        xs, ys = zip(*points)
        a, b = np.polyfit(ys, xs, 1)  # x = a*y + b for near-vertical lane lines.
        return [[int(a*y_top+b), y_top], [int(a*y_bottom+b), y_bottom]]
