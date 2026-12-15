"""Metric measurements on a calibrated road plane.

The module deliberately refuses to report metre distances from a single
reference line alone.  A monocular image only becomes metric when callers
provide at least four image-to-ground correspondences (or a precomputed
homography).  This prevents a UI calibration mistake from becoming a falsely
precise safety value.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

import cv2
import numpy as np


Point = tuple[float, float]
FRONT_VEHICLE_LANE_FRACTION = 0.70
EGO_PATH_HALF_WIDTH_M = 1.3


def _point(value: Any) -> Point:
    if isinstance(value, dict):
        return float(value["x"]), float(value["y"])
    if isinstance(value, (list, tuple)) and len(value) == 2:
        return float(value[0]), float(value[1])
    raise ValueError("Point must be [x, y] or {x, y}")


def _lane_crossings(polygon: list[Point], y: float) -> list[tuple[float, bool]]:
    intersections = []
    for (ax, ay), (bx, by) in zip(polygon, polygon[1:] + polygon[:1]):
        if min(ay, by) <= y < max(ay, by):
            intersections.append((ax + (bx - ax) * (y - ay) / (by - ay), by > ay))
    return sorted(intersections)


def _inside_front_vehicle_corridor(polygon: list[Point], contact: Point) -> bool:
    if len(polygon) < 3 or not np.isfinite(polygon).all():
        return False
    x, y = contact
    rows = sorted({vertex[1] for vertex in polygon})
    bottom = rows[-1]
    if len(rows) < 2 or y > bottom:
        return False
    # Use the near end to identify the inside of the lane. Noisy Hough fits
    # sometimes cross, which creates a second, reversed lobe in the distance.
    near_end = _lane_crossings(polygon, bottom - 0.01 * (bottom - rows[-2]))
    row = _lane_crossings(polygon, min(y, np.nextafter(bottom, -np.inf)))
    if len(near_end) != 2 or len(row) != 2 or row[0][1] != near_end[0][1]:
        return False
    left, right = row[0][0], row[1][0]
    centre = (left + right) / 2
    return right > left and abs(x - centre) <= (right - left) * FRONT_VEHICLE_LANE_FRACTION / 2


@dataclass(frozen=True)
class Measurement:
    valid: bool
    confidence: float
    reason: str | None = None


class RoadGeometry:
    """Maps image pixels to X (right), Z (forward) metres on the road plane."""

    def __init__(self, image_to_ground: np.ndarray | None, confidence: float,
                 reason: str | None = None) -> None:
        self.h = image_to_ground
        self.confidence = float(np.clip(confidence, 0.0, 1.0))
        self.reason = reason

    @classmethod
    def from_calibration(cls, calibration: dict[str, Any]) -> "RoadGeometry":
        """Build a geometry model from four or more explicitly metric points.

        Expected correspondence schema::

            {"image": [u, v], "ground": [x_metres, z_metres]}

        `camera_height_m`, `known_scale_line`, and a drawn `stop_line` are
        retained by the UI as audit information but are insufficient by
        themselves to recover a full metric projective transform.
        """
        rows = calibration.get("ground_correspondences", [])
        if len(rows) < 4:
            return cls(None, 0.0, "需要至少四個具有公尺座標的道路校正點")
        try:
            image = np.asarray([_point(row["image"]) for row in rows], dtype=np.float32)
            ground = np.asarray([_point(row["ground"]) for row in rows], dtype=np.float32)
        except (KeyError, TypeError, ValueError) as exc:
            return cls(None, 0.0, f"校正點格式錯誤：{exc}")
        if not np.isfinite(image).all() or not np.isfinite(ground).all():
            return cls(None, 0.0, "校正點包含非有限數值")
        h, inliers = cv2.findHomography(image, ground, cv2.RANSAC, 3.0)
        if h is None or inliers is None:
            return cls(None, 0.0, "無法建立道路平面轉換")
        count = int(inliers.ravel().sum())
        if count < 4:
            return cls(None, 0.0, "道路校正點不一致")
        projected = cv2.perspectiveTransform(image.reshape(-1, 1, 2), h).reshape(-1, 2)
        errors = np.linalg.norm(projected - ground, axis=1)
        median_error = float(np.median(errors[inliers.ravel().astype(bool)]))
        # A 10 cm inlier reprojection error is excellent; >1 m is not usable.
        confidence = min(1.0, count / len(rows)) * max(0.0, 1.0 - median_error / 1.0)
        if confidence < 0.35:
            return cls(None, confidence, "道路平面誤差過大，請重新校正")
        return cls(h, confidence, None)

    @property
    def valid(self) -> bool:
        return self.h is not None

    def project(self, image_point: Point) -> tuple[float, float] | None:
        if self.h is None:
            return None
        point = np.asarray([[image_point]], dtype=np.float32)
        mapped = cv2.perspectiveTransform(point, self.h)[0, 0]
        if not np.isfinite(mapped).all() or mapped[1] < -0.5:
            return None
        return float(mapped[0]), float(mapped[1])

    def stop_line_distance(self, stop_line: Iterable[Any]) -> dict[str, Any]:
        """Return longitudinal distance to the midpoint of a drawn stop line."""
        line = list(stop_line)
        if len(line) != 2:
            return self._invalid("停止線必須有兩個端點")
        try:
            left, right = _point(line[0]), _point(line[1])
        except ValueError as exc:
            return self._invalid(str(exc))
        a, b = self.project(left), self.project(right)
        if a is None or b is None:
            return self._invalid("停止線未落在可信道路平面")
        forward = (a[1] + b[1]) / 2.0
        return {"valid": True, "distance_m": round(forward, 2),
                "confidence": round(self.confidence, 3), "ground_endpoints": [a, b]}

    def vehicle_distance(self, box: dict[str, Any], ego_lane_polygon: Iterable[Any] | None = None, *,
                         ego_path_centre_m: float | None = None) -> dict[str, Any]:
        """Use the bottom-centre of a tracked vehicle box as its tyre contact proxy."""
        try:
            x, y, w, h = (float(box[key]) for key in ("x", "y", "w", "h"))
        except (KeyError, TypeError, ValueError):
            return self._invalid("車輛框必須含 x、y、w、h")
        if w <= 1 or h <= 1:
            return self._invalid("車輛框大小無效")
        contact_pixel = (x + w / 2.0, y + h)
        contact = self.project(contact_pixel)
        if contact is None:
            return self._invalid("車輪接觸點不在可信道路平面")
        # Small/flat boxes have less reliable contact points than large tracked cars.
        box_quality = min(1.0, h / 80.0)
        confidence = self.confidence * (0.55 + 0.45 * box_quality)
        in_ego_lane = False
        if ego_lane_polygon is not None:
            try:
                polygon = [_point(point) for point in ego_lane_polygon]
                in_ego_lane = _inside_front_vehicle_corridor(polygon, contact_pixel)
            except (KeyError, TypeError, ValueError):
                pass
        result = {"valid": True, "distance_m": round(contact[1], 2),
                "lateral_offset_m": round(contact[0], 2), "confidence": round(confidence, 3),
                "contact_pixel": [round(contact_pixel[0], 1), round(contact_pixel[1], 1)],
                "in_ego_lane": bool(in_ego_lane)}
        if ego_path_centre_m is not None:
            # The calibration defines the forward axis. The projected image
            # centre locates the mounted camera laterally on that ground plane.
            result["in_ego_path"] = contact[1] > 0 and abs(contact[0] - ego_path_centre_m) <= EGO_PATH_HALF_WIDTH_M
        return result

    def describe(self) -> dict[str, Any]:
        return {"valid": self.valid, "confidence": round(self.confidence, 3), "reason": self.reason}

    def _invalid(self, reason: str) -> dict[str, Any]:
        return {"valid": False, "distance_m": None, "confidence": 0.0, "reason": reason}


def scale_check(calibration: dict[str, Any]) -> dict[str, Any]:
    """Compare a user-marked known line against the metric homography.

    This is an audit only.  A single line cannot safely repair a perspective
    calibration, but it can expose the most common cause of a proportional
    speed error: ground coordinates entered at the wrong metre scale.
    """
    geometry = RoadGeometry.from_calibration(calibration)
    if not geometry.valid:
        return {"valid": False, "reason": geometry.reason or "道路校正無效"}
    line = calibration.get("known_scale_line")
    try:
        known_m = float(calibration.get("known_length_m"))
        if not known_m > 0 or not isinstance(line, dict):
            raise ValueError
        start = (float(line["x1"]), float(line["y1"]))
        end = (float(line["x2"]), float(line["y2"]))
    except (TypeError, ValueError, KeyError):
        return {"valid": False, "reason": "未標記已知尺度線"}
    ground_start, ground_end = geometry.project(start), geometry.project(end)
    if ground_start is None or ground_end is None:
        return {"valid": False, "reason": "尺度線未落在可信道路平面"}
    projected_m = float(np.linalg.norm(np.subtract(ground_end, ground_start)))
    if projected_m < 1e-4:
        return {"valid": False, "reason": "尺度線投影長度無效"}
    ratio = known_m / projected_m
    return {
        "valid": True,
        "known_length_m": round(known_m, 3),
        "projected_length_m": round(projected_m, 3),
        "scale_ratio": round(ratio, 3),
        "direction": "longitudinal" if abs(ground_end[1] - ground_start[1]) >= abs(ground_end[0] - ground_start[0])
        else "lateral",
    }


def measure(calibration: dict[str, Any], stop_line: Iterable[Any] | None = None,
            vehicles: Iterable[dict[str, Any]] | None = None,
            ego_lane_polygon: Iterable[Any] | None = None, *,
            ego_path_origin: Point | None = None) -> dict[str, Any]:
    geometry = RoadGeometry.from_calibration(calibration)
    response: dict[str, Any] = {"calibration": geometry.describe(), "stop_line": None,
                                "vehicles": [], "ego_vehicle": None}
    if stop_line is not None:
        response["stop_line"] = geometry.stop_line_distance(stop_line)
    if vehicles is not None:
        path_centre = None
        if ego_path_origin is not None:
            try:
                origin = _point(ego_path_origin)
                ground = geometry.project(origin) if np.isfinite(origin).all() else None
                if ground is not None:
                    path_centre = ground[0]
            except (KeyError, TypeError, ValueError):
                pass
            ego_lane_polygon = None
        response["vehicles"] = [geometry.vehicle_distance(box, ego_lane_polygon, ego_path_centre_m=path_centre)
                                for box in vehicles]
        membership = "in_ego_path" if ego_path_origin is not None else "in_ego_lane"
        in_path = [vehicle for vehicle in response["vehicles"] if vehicle.get(membership)]
        response["ego_vehicle"] = min(in_path, key=lambda vehicle: vehicle["distance_m"], default=None)
    return response
