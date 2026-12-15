"""Conservative monocular self-speed estimation on a calibrated road plane."""
from __future__ import annotations

import json
from collections import deque
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from geometry import RoadGeometry
from road_patch_speed import match_road_patches


@dataclass
class FlowWindow:
    timestamp: float
    anchors: np.ndarray
    points: np.ndarray
    seeded: int
    steps: int = 0


class VisualSpeedEstimator:
    """Tracks static road features and maps their motion through a metric homography.

    The estimator intentionally returns no speed until it has two valid, timestamped
    frames and enough consistent ground-plane feature tracks.
    """

    MIN_SEEDED_FEATURES = 8
    MIN_TRACKED_FEATURES = 5
    SPEED_WINDOW_S = .275
    MAX_METRES_PER_PIXEL = .55  # In a 960-pixel-wide speed frame.
    MIN_SPEED_CONFIDENCE = .06

    def __init__(self) -> None:
        self.previous_gray: np.ndarray | None = None
        self.previous_timestamp: float | None = None
        self.calibration_key: str | None = None
        self.previous_road_mask: np.ndarray | None = None
        self.smoothed_kmh: float | None = None
        self.recent_raw_speeds: list[tuple[float, float]] = []
        self.flow_window: FlowWindow | None = None
        self.patch_frames: deque[tuple[float, np.ndarray, np.ndarray]] = deque(maxlen=7)
        self.last_patch_attempt: float | None = None
        self.last_large_patch_attempt: float | None = None

    def reset(self) -> None:
        self.previous_gray = None
        self.previous_timestamp = None
        self.calibration_key = None
        self.previous_road_mask = None
        self.smoothed_kmh = None
        self.recent_raw_speeds = []
        self.flow_window = None
        self.patch_frames.clear()
        self.last_patch_attempt = None
        self.last_large_patch_attempt = None

    def estimate(self, image: np.ndarray, timestamp_s: float, calibration: dict[str, Any],
                 road_mask: np.ndarray | None = None, dynamic_boxes: list[dict[str, Any]] | None = None,
                 road_polygon: list[list[float]] | None = None, incremental: bool = False) -> dict[str, Any]:
        result = self._estimate_flow(image, timestamp_s, calibration, road_mask, dynamic_boxes,
                                     road_polygon, incremental)
        if not incremental or result.get("pending"):
            return result
        motion_candidates = result.get("debug", {}).get("conflicting_motion_kmh", [])
        measurement = result
        if result["valid"]:
            if motion_candidates:
                measurement = self._patch_fallback(calibration, result, corroborate=motion_candidates)
        elif len(self.patch_frames) >= 2 and (
            self.last_patch_attempt is None or timestamp_s - self.last_patch_attempt >= .24
        ):
            # Bound fallback work when LK keeps losing tracks and restarts early.
            self.last_patch_attempt = timestamp_s
            measurement = self._patch_fallback(calibration, result, corroborate=motion_candidates)
            if measurement is result and motion_candidates:
                measurement = self._patch_fallback(calibration, result)
        if not measurement["valid"] or measurement["raw_speed_kmh"] < 12.:
            recovered = self._large_patch_fallback(calibration, measurement, timestamp_s)
            if recovered is not None:
                measurement = recovered
        return self._publish_flow(measurement, timestamp_s) if measurement["valid"] else measurement

    def _estimate_flow(self, image: np.ndarray, timestamp_s: float, calibration: dict[str, Any],
                       road_mask: np.ndarray | None, dynamic_boxes: list[dict[str, Any]] | None,
                       road_polygon: list[list[float]] | None, incremental: bool) -> dict[str, Any]:
        geometry = RoadGeometry.from_calibration(calibration)
        if not geometry.valid:
            self.reset()
            return self._invalid(geometry.reason or "道路校正無效")
        if not np.isfinite(timestamp_s):
            self.reset()
            return self._invalid("時間戳無效")
        correspondences = calibration.get("ground_correspondences", [])
        if len(correspondences) < 6:
            self.reset()
            return self._invalid("速度估測至少需要 6 個道路校正點")
        key = json.dumps({"ground": correspondences, "manual_lane": calibration.get("manual_lane", []),
                          "incremental": incremental},
                         sort_keys=True, ensure_ascii=False)
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        mask = self._road_region(gray, calibration, road_mask, dynamic_boxes or [], road_polygon or [])
        allowed = self._outside_timestamp(gray.shape)
        mask = cv2.bitwise_and(mask, allowed)
        if incremental:
            if (self.calibration_key != key or self.previous_gray is None
                    or self.previous_gray.shape != gray.shape or self.previous_timestamp is None
                    or not .015 <= timestamp_s - self.previous_timestamp <= .5):
                self.patch_frames.clear()
                self.last_patch_attempt = None
                self.last_large_patch_attempt = None
            # The patch grid itself is bounded by the calibrated footprint.
            # Avoid rejecting true road patches when the detected lane jumps.
            patch_mask = allowed.copy()
            if road_mask is not None and road_mask.shape == gray.shape:
                patch_mask[road_mask == 0] = 0
            self._exclude_boxes(patch_mask, dynamic_boxes or [])
            self.patch_frames.append((timestamp_s, gray, patch_mask))
        flow_debug: dict[str, Any] = {}
        if self.calibration_key != key:
            self.flow_window = None
            self._seed(gray, timestamp_s, key, mask)
            return self._invalid("校正已變更，正在建立速度基準", debug=flow_debug)
        if self.previous_gray is None or self.previous_timestamp is None:
            self._seed(gray, timestamp_s, key, mask)
            return self._invalid("正在建立速度基準", debug=flow_debug)
        dt = timestamp_s - self.previous_timestamp
        if self.previous_gray.shape != gray.shape or not 0.015 <= dt <= 1.0:
            self.flow_window = None
            self._seed(gray, timestamp_s, key, mask)
            return self._invalid("影格時間差不合理，已重設速度追蹤", dt_s=round(dt, 4), debug=flow_debug)

        window = self.flow_window if incremental else None
        if window is None:
            points = self._road_features(self.previous_gray, calibration, None, [], [],
                                         prepared_mask=self.previous_road_mask)
            if points is None or len(points) < self.MIN_SEEDED_FEATURES:
                count = 0 if points is None else len(points)
                self._seed(gray, timestamp_s, key, mask)
                return self._invalid("道路特徵不足", dt_s=round(dt, 4), features=count,
                                     debug={**flow_debug, "candidates": count, "lk_tracked": 0, "road_points": 0,
                                            "ransac_inliers": 0, "tracks": []})
            window = FlowWindow(self.previous_timestamp, points.reshape(-1, 2), points, len(points))
        points = window.points
        next_points, status, _ = cv2.calcOpticalFlowPyrLK(
            self.previous_gray, gray, points, None,
            winSize=(21, 21), maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
        )
        if next_points is None or status is None:
            self.flow_window = None
            self._seed(gray, timestamp_s, key, mask)
            return self._invalid("無法追蹤道路特徵", dt_s=round(dt, 4), features=len(points), debug=flow_debug)
        # A forward LK status alone is not enough: a repeated lane marking can
        # be tracked to a plausible-looking but wrong location.  Track each
        # result back to the previous frame and retain only round trips within
        # 1.2 pixels.
        back_points, back_status, _ = cv2.calcOpticalFlowPyrLK(
            gray, self.previous_gray, next_points, None,
            winSize=(21, 21), maxLevel=3,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
        )
        old_all, new_all = points.reshape(-1, 2), next_points.reshape(-1, 2)
        lk_ok = status.reshape(-1).astype(bool)
        if back_points is not None and back_status is not None:
            round_trip = np.linalg.norm(back_points.reshape(-1, 2) - old_all, axis=1)
            lk_ok &= back_status.reshape(-1).astype(bool) & (round_trip <= 1.2)
        elif incremental:
            lk_ok[:] = False
        height, width = gray.shape
        x, y = new_all.T
        lk_ok &= (x >= 0) & (x < width) & (y >= 0) & (y < height)
        ids = np.flatnonzero(lk_ok)
        lk_ok[ids] &= allowed[y[ids].astype(int), x[ids].astype(int)] > 0
        dt = timestamp_s - window.timestamp
        window.steps += 1
        flow_debug["flow_steps"] = window.steps
        if incremental and dt < self.SPEED_WINDOW_S and np.count_nonzero(lk_ok) >= self.MIN_TRACKED_FEATURES:
            window.anchors = window.anchors[lk_ok]
            window.points = next_points[lk_ok]
            self.flow_window = window
            self._seed(gray, timestamp_s, key, mask)
            return self._invalid("正在累積速度位移", pending=True, dt_s=round(dt, 4),
                                 debug={**flow_debug, "candidates": window.seeded,
                                        "lk_tracked": len(window.points)})
        self.flow_window = None
        # LK can return a formally valid zero/sub-pixel update when its local
        # patch is too flat or repetitive.  Those points formed a dominant
        # zero-motion RANSAC model around 1:37 even while lane markings moved
        # visibly by many pixels.  A speed estimate needs measurable image
        # motion; retain the tiny threshold only for the flow consensus stage.
        pixel_motion = np.linalg.norm(new_all - window.anchors, axis=1)
        measurable_motion = pixel_motion >= max(.30, .50 * dt)
        lk_ok &= measurable_motion
        old_lk, new_lk = window.anchors[lk_ok], new_all[lk_ok]
        # A pixel-space homography RANSAC is retained as a diagnostic, but is
        # not a hard gate.  At wide-angle close range it repeatedly chose a
        # small zero-flow or large-flow cluster instead of the road's metric
        # consensus.  Forward/backward LK plus median/MAD after projection is
        # the authoritative filter for speed.
        ransac_diagnostic = np.ones(len(old_lk), dtype=bool)
        if len(old_lk) >= 4:
            _, ransac_mask = cv2.findHomography(old_lk.reshape(-1, 1, 2), new_lk.reshape(-1, 1, 2),
                                                cv2.RANSAC, 2.5)
            if ransac_mask is not None:
                ransac_diagnostic = ransac_mask.reshape(-1).astype(bool)
        records: list[dict[str, Any]] = []
        rejected: list[dict[str, Any]] = []
        rejected_projection = 0
        for old, new in zip(old_lk, new_lk):
            old_ground, new_ground = geometry.project(tuple(old)), geometry.project(tuple(new))
            if old_ground is None or new_ground is None:
                continue
            # A plausible forward delta is insufficient near the homography's
            # horizon, where one pixel can become metres of apparent travel.
            if not self._stable_projection(geometry.h, old, new, old_ground[1], new_ground[1], width):
                rejected_projection += 1
                if len(rejected) < 50:
                    rejected.append({"old": old.round(1).tolist(), "new": new.round(1).tolist(),
                                     "state": "projection", "source": "surface"})
                continue
            # Static ground points move towards the camera, so their camera-relative Z decreases.
            forward = old_ground[1] - new_ground[1]
            # Keep only physically plausible forward movement.  The former
            # 8 m/s guard silently rejected normal urban-road speeds above
            # about 29 km/h before the final 180 km/h sanity check ran.
            if 0.0 < forward < 55.6 * dt:
                records.append({"delta": forward, "old": old, "new": new})
            elif len(rejected) < 50:
                rejected.append({"old": [round(float(old[0]), 1), round(float(old[1]), 1)],
                                 "new": [round(float(new[0]), 1), round(float(new[1]), 1)],
                                 "state": "motion", "source": "surface"})
        self._seed(gray, timestamp_s, key, mask)
        debug_base = {**flow_debug, "candidates": window.seeded, "lk_tracked": int(len(old_lk)),
                      "road_points": int(len(records)), "ransac_inliers": int(ransac_diagnostic.sum()),
                      "rejected_projection": rejected_projection}
        if len(records) < self.MIN_TRACKED_FEATURES:
            return self._invalid("可信道路追蹤點不足", dt_s=round(dt, 4), features=len(records),
                                 debug={**debug_base, "tracks": rejected})
        consensus = self._region_consensus(records, width, height, dt)
        debug_base["reference"] = "road"
        if consensus is None:
            return self._invalid("路面分區位移缺乏共識", dt_s=round(dt, 4), features=len(records),
                                 debug={**debug_base, "tracks": rejected})
        keep, median, region_count, agreeing_regions = consensus
        debug_base.update(region_count=region_count, agreeing_regions=agreeing_regions)
        values = np.asarray([record["delta"] for record in records], dtype=np.float32)
        inliers = values[keep]
        tracks = []
        for record, is_kept in zip(records, keep):
            target = tracks if is_kept else rejected
            if len(target) < (80 if is_kept else 50):
                target.append({"old": [round(float(record["old"][0]), 1), round(float(record["old"][1]), 1)],
                               "new": [round(float(record["new"][0]), 1), round(float(record["new"][1]), 1)],
                               "state": "accepted" if is_kept else "median", "source": "surface"})
        if len(inliers) < self.MIN_TRACKED_FEATURES:
            return self._invalid("道路追蹤離群值過多", dt_s=round(dt, 4), features=len(inliers),
                                 debug={**debug_base, "tracks": tracks + rejected})
        raw_kmh = median / dt * 3.6
        if not 0.0 <= raw_kmh <= 180.0:
            return self._invalid("推估車速超出合理範圍", dt_s=round(dt, 4), features=len(inliers),
                                 debug={**debug_base, "tracks": tracks + rejected})
        # Score the final consensus in km/h. An absolute error scale also
        # works near a stop, where dividing dispersion by speed is unstable.
        spread = float(np.median(np.abs(inliers / dt * 3.6 - raw_kmh)))
        consistency = 1 / (1 + (spread / max(3.0, .12 * raw_kmh)) ** 2)
        support = agreeing_regions / region_count
        confidence = (geometry.confidence * min(1.0, len(inliers) / 30.0)
                      * min(1., agreeing_regions / 3.) * support * consistency)
        if confidence < self.MIN_SPEED_CONFIDENCE:
            low_confidence_tracks = [{**track, "state": "low_confidence"} for track in tracks]
            return self._invalid("採用點的一致性不足", dt_s=round(dt, 4), features=len(inliers),
                                 debug={**debug_base, "tracks": rejected + low_confidence_tracks,
                                        "candidate_confidence": round(confidence, 3)})
        if incremental and raw_kmh < 3.0:
            conflicting = values[~keep] / dt * 3.6
            debug_base["conflicting_motion_kmh"] = conflicting[(conflicting >= 8.) & (conflicting <= 180.)].tolist()
            if self._road_image_is_changing(window.timestamp) or self._contradicts_recent_motion(timestamp_s, raw_kmh):
                return self._invalid("近零速度與路面影像變化不一致", dt_s=round(dt, 4), features=len(inliers),
                                     debug={**debug_base, "tracks": rejected +
                                            [{**track, "state": "low_confidence"} for track in tracks]})
        flow = {"valid": True, "raw_speed_kmh": raw_kmh, "confidence": confidence, "dt_s": dt,
                "features": len(inliers), "debug": {**debug_base, "tracks": tracks + rejected}}
        return flow if incremental else self._publish_flow(flow, timestamp_s)

    @staticmethod
    def _road_cells(width: int, height: int):
        # Image-relative regions let near and middle-distance road features
        # compete independently of the configured world-coordinate origin.
        rows = (0, round(.70 * height), round(.85 * height), height)
        columns = tuple(round(width * i / 4) for i in range(5))
        for y0, y1 in zip(rows, rows[1:]):
            for x0, x1 in zip(columns, columns[1:]):
                yield x0, y0, x1, y1

    @classmethod
    def _region_consensus(cls, records: list[dict[str, Any]], width: int, height: int,
                          dt: float) -> tuple[np.ndarray, float, int, int] | None:
        origins = np.asarray([record["old"] for record in records], dtype=np.float32)
        values = np.asarray([record["delta"] for record in records], dtype=np.float64)
        groups = []
        for x0, y0, x1, y1 in cls._road_cells(width, height):
            ids = np.flatnonzero((origins[:, 0] >= x0) & (origins[:, 0] < x1)
                                 & (origins[:, 1] >= y0) & (origins[:, 1] < y1))
            if len(ids) < 2:
                continue
            median = float(np.median(values[ids]))
            mad = float(np.median(np.abs(values[ids] - median)))
            tolerance = min(max(.035, 3.0 * 1.4826 * mad), max(.14, 2.0 * dt, .35 * median))
            ids = ids[np.abs(values[ids] - median) <= tolerance]
            if len(ids) >= 2:
                groups.append((ids, float(np.median(values[ids])), np.median(origins[ids], axis=0)))
        clusters = set()
        for _, leader, _ in groups:
            tolerance = max(1.5 * dt, .20 * leader)
            members = tuple(i for i, (_, delta, _) in enumerate(groups) if abs(delta - leader) <= tolerance)
            if (len(members) >= 2 and sum(len(groups[i][0]) for i in members) >= cls.MIN_TRACKED_FEATURES
                    and any(abs(groups[i][2][0] - groups[j][2][0]) >= .12 * width
                            or abs(groups[i][2][1] - groups[j][2][1]) >= .11 * height
                            for i in members for j in members if i < j)):
                clusters.add(members)
        if not clusters:
            return None
        best = max(clusters, key=lambda members: (len(members), members))
        # A single dense area cannot win a tie between separate motions.
        if any(len(other) == len(best) and not set(other).intersection(best) for other in clusters):
            return None
        median = float(np.median([groups[i][1] for i in best]))
        keep = np.zeros(len(records), dtype=bool)
        for i in best:
            keep[groups[i][0]] = True
        return keep, median, len(groups), len(best)

    def _publish_flow(self, flow: dict[str, Any], timestamp_s: float) -> dict[str, Any]:
        return self._publish_speed(flow["raw_speed_kmh"], flow["confidence"], timestamp_s,
                                   flow["dt_s"], flow["features"], flow["debug"])

    def _publish_speed(self, raw_kmh: float, confidence: float, timestamp_s: float,
                       dt: float, features: int, debug: dict[str, Any]) -> dict[str, Any]:
        history = [(t, value) for t, value in self.recent_raw_speeds if 0 <= timestamp_s - t <= .8]
        self.recent_raw_speeds = history + [(timestamp_s, raw_kmh)]
        consensus_kmh = float(np.median([value for _, value in self.recent_raw_speeds]))
        self.smoothed_kmh = consensus_kmh if self.smoothed_kmh is None or not history else \
            0.45 * consensus_kmh + 0.55 * self.smoothed_kmh
        return {"valid": True, "speed_kmh": round(self.smoothed_kmh, 2), "raw_speed_kmh": round(raw_kmh, 2),
                "consensus_speed_kmh": round(consensus_kmh, 2),
                "confidence": round(float(np.clip(confidence, 0, 1)), 3), "dt_s": round(dt, 4),
                "features": features, "reason": None, "debug": debug}

    def _road_image_is_changing(self, timestamp: float) -> bool:
        reference = next((entry for entry in self.patch_frames if entry[0] == timestamp), None)
        if reference is None:
            return False
        _, old, old_mask = reference
        _, new, new_mask = self.patch_frames[-1]
        height, width = old.shape
        for y1, y2, x1, x2, threshold in ((.69, .91, .36, .64, 4.), (.70, .89, .18, .82, 5.)):
            region = np.s_[int(y1*height):int(y2*height), int(x1*width):int(x2*width)]
            usable = (old_mask[region] > 0) & (new_mask[region] > 0)
            if (np.count_nonzero(usable) > .4 * usable.size
                    and float(np.mean(cv2.absdiff(old[region], new[region])[usable])) >= threshold):
                return True
        return False

    def _contradicts_recent_motion(self, timestamp: float, speed: float) -> bool:
        recent = [(t, value) for t, value in self.recent_raw_speeds if 0 < timestamp - t <= .65]
        if len(recent) < 2:
            return False
        t, _ = recent[-1]
        prior = float(np.median([value for _, value in recent]))
        # 36 km/h per second is about 10 m/s². Give the measurement
        # additional leeway for short windows and the usual visual noise.
        return prior - speed > max(12., 36. * (timestamp - t))

    def _patch_estimates(self, calibration: dict[str, Any], *, allow_sparse: bool = False,
                         large: bool = False) -> list[tuple[float, int, float, float]]:
        if not self.patch_frames:
            return []
        t, gray, mask = self.patch_frames[-1]
        references = sorted(
            (entry for entry in self.patch_frames if .17 <= t - entry[0] <= .38),
            key=lambda entry: abs(t - entry[0] - .24),
        )[:2]
        if len(references) < (2 if large else 1):
            return []
        geometry = RoadGeometry.from_calibration(calibration)
        ground = np.asarray([(point["x"], point["y"]) if isinstance(point, dict) else point
                             for point in (row["ground"] for row in calibration["ground_correspondences"])],
                            np.float64)
        estimates = []
        for anchor, previous, previous_mask in references:
            dt = t - anchor
            motion = match_road_patches(previous, gray, previous_mask, mask, geometry.h, ground, dt,
                                        allow_sparse=allow_sparse, large=large)
            if large and motion is None:
                # Both baselines are required, so the second search cannot recover this estimate.
                return []
            if motion is not None:
                distance, patches, quality = motion
                estimates.append((distance / dt * 3.6, patches, quality, dt))
        return estimates

    def _large_patch_fallback(self, calibration: dict[str, Any], flow: dict[str, Any],
                              timestamp_s: float) -> dict[str, Any] | None:
        if len(self.patch_frames) < 4 or (
            self.last_large_patch_attempt is not None and timestamp_s - self.last_large_patch_attempt < .24
        ):
            return None
        self.last_large_patch_attempt = timestamp_s
        estimates = self._patch_estimates(calibration, large=True)
        if len(estimates) != 2:
            return None
        speeds = [item[0] for item in estimates]
        speed = float(np.mean(speeds))
        # Both estimates must show measurable forward travel. A single large
        # patch or a stationary edge does not establish a replacement speed.
        if min(speeds) < 10. or np.ptp(speeds) > max(5., .15 * speed):
            return None
        dt = max(item[3] for item in estimates)
        patches = min(item[1] for item in estimates)
        quality = min(item[2] for item in estimates)
        geometry = RoadGeometry.from_calibration(calibration)
        confidence = geometry.confidence * min(.55, patches / 10.) * quality
        if confidence < self.MIN_SPEED_CONFIDENCE:
            return None
        flow_speed = flow.get("raw_speed_kmh")
        debug = {**flow.get("debug", {}), "reference": "large_patches", "tracks": [], "patch_count": patches,
                 "overridden_flow_kmh": None if flow_speed is None else round(flow_speed, 2),
                 "patch_baselines_s": [round(item[3], 3) for item in estimates]}
        return {"valid": True, "raw_speed_kmh": speed, "confidence": confidence, "dt_s": dt,
                "features": patches, "debug": debug}

    def _patch_fallback(self, calibration: dict[str, Any], flow: dict[str, Any], *,
                        corroborate: list[float] | None = None) -> dict[str, Any]:
        estimates = self._patch_estimates(calibration, allow_sparse=bool(corroborate))
        if not estimates or (corroborate and len(estimates) < 2):
            return flow
        speed, patches, quality, dt = max(estimates, key=lambda item: (item[1], item[2]))
        if any(abs(item[0] - speed) > max(7., .22 * speed) for item in estimates):
            return flow
        geometry = RoadGeometry.from_calibration(calibration)
        confidence = geometry.confidence * min(.65, patches / 12.) * quality
        debug = {**flow.get("debug", {}), "reference": "patches", "patch_count": patches, "tracks": []}
        if corroborate:
            # Cross-check the same moving LK evidence against both baselines.
            if not any(all(abs(item[0] - candidate) <= max(4., .15 * candidate) for item in estimates)
                       for candidate in corroborate):
                return flow
            speed = float(np.median([item[0] for item in estimates]))
            dt = max(item[3] for item in estimates)
            flow_speed = flow.get("raw_speed_kmh")
            debug.update(reference="corroborated_patches",
                         overridden_flow_kmh=None if flow_speed is None else round(flow_speed, 2),
                         patch_baselines_s=[round(item[3], 3) for item in estimates])
        if confidence < self.MIN_SPEED_CONFIDENCE:
            return flow
        return {"valid": True, "raw_speed_kmh": speed, "confidence": confidence, "dt_s": dt,
                "features": patches, "debug": debug}

    @staticmethod
    def _outside_timestamp(shape: tuple[int, int]) -> np.ndarray:
        # SPCAM footage has a burned-in timestamp and camera label here.
        height, width = shape
        allowed = np.full(shape, 255, np.uint8)
        allowed[round(.918 * height):round(.963 * height),
                round(.072 * width):round(.308 * width)] = 0
        return allowed

    @classmethod
    def _stable_projection(cls, h: np.ndarray, old: np.ndarray, new: np.ndarray,
                           old_y: float, new_y: float, width: int) -> bool:
        old_d = float(h[2] @ (*old, 1.))
        new_d = float(h[2] @ (*new, 1.))
        if old_d * new_d <= 0 or min(abs(old_d), abs(new_d)) < 1e-9:
            return False
        old_slope = np.linalg.norm((h[1, :2] - old_y * h[2, :2]) / old_d)
        new_slope = np.linalg.norm((h[1, :2] - new_y * h[2, :2]) / new_d)
        return max(old_slope, new_slope) * width / 960 <= cls.MAX_METRES_PER_PIXEL

    def _seed(self, gray: np.ndarray, timestamp_s: float, key: str, mask: np.ndarray) -> None:
        self.previous_gray, self.previous_timestamp, self.calibration_key = gray, timestamp_s, key
        self.previous_road_mask = mask

    @staticmethod
    def _road_region(gray: np.ndarray, calibration: dict[str, Any], road_mask: np.ndarray | None,
                     dynamic_boxes: list[dict[str, Any]], road_polygon: list[list[float]]) -> np.ndarray:
        height, width = gray.shape[:2]
        mask = np.zeros_like(gray)
        # The current lane detector polygon follows road perspective as the
        # vehicle travels.  Expand it to include adjacent lanes: static road
        # texture there has the same ego-motion and is useful when the current
        # lane itself has few painted markings.
        if isinstance(road_polygon, list) and len(road_polygon) == 4:
            try:
                points = np.asarray([[float(p[0]), float(p[1])] for p in road_polygon], np.float32)
                # lane_detector returns top-left, top-right, bottom-right,
                # bottom-left.  Expand each horizontal pair about its centre
                # to roughly cover the current plus one neighbouring lane on
                # either side.
                top_center = (points[0] + points[1]) / 2
                bottom_center = (points[3] + points[2]) / 2
                factor = 2.6
                expanded = np.asarray([
                    top_center + (points[0] - top_center) * factor,
                    top_center + (points[1] - top_center) * factor,
                    bottom_center + (points[2] - bottom_center) * factor,
                    bottom_center + (points[3] - bottom_center) * factor,
                ], np.int32)
                polygon = expanded.reshape(1, -1, 2)
            except (IndexError, TypeError, ValueError):
                polygon = None
        else:
            polygon = None
        lane = calibration.get("manual_lane", [])
        if polygon is None and isinstance(lane, list) and len(lane) == 4:
            try:
                polygon = np.asarray([[(int(p["x"]), int(p["y"])) for p in lane]], np.int32)
            except (KeyError, TypeError, ValueError):
                polygon = None
        if polygon is None:
            try:
                marked = np.asarray([[float(row["image"]["x"]), float(row["image"]["y"])]
                                     for row in calibration.get("ground_correspondences", [])], np.float32)
                polygon = cv2.convexHull(marked.astype(np.int32)).reshape(1, -1, 2) if len(marked) >= 3 else None
            except (KeyError, TypeError, ValueError):
                polygon = None
        if polygon is None or cv2.contourArea(polygon) < 500:
            polygon = np.asarray([[(int(width * .12), height), (int(width * .38), int(height * .54)),
                                   (int(width * .62), int(height * .54)), (int(width * .88), height)]], np.int32)
        cv2.fillPoly(mask, polygon, 255)
        if road_mask is not None and road_mask.shape == gray.shape:
            mask = cv2.bitwise_and(mask, (road_mask.astype(np.uint8) > 0).astype(np.uint8) * 255)
        VisualSpeedEstimator._exclude_boxes(mask, dynamic_boxes)
        return mask

    @staticmethod
    def _exclude_boxes(mask: np.ndarray, dynamic_boxes: list[dict[str, Any]]) -> None:
        height, width = mask.shape
        for box in dynamic_boxes:
            try:
                x, y, w, h = (int(float(box[key])) for key in ("x", "y", "w", "h"))
            except (KeyError, TypeError, ValueError):
                continue
            # Small padding also removes feature points on a moving vehicle's edge.
            cv2.rectangle(mask, (max(0, x - 12), max(0, y - 12)),
                          (min(width - 1, x + w + 12), min(height - 1, y + h + 12)), 0, -1)

    @staticmethod
    def _road_features(gray: np.ndarray, calibration: dict[str, Any], road_mask: np.ndarray | None,
                       dynamic_boxes: list[dict[str, Any]], road_polygon: list[list[float]],
                       prepared_mask: np.ndarray | None = None) -> np.ndarray | None:
        height, width = gray.shape
        mask = prepared_mask if prepared_mask is not None else VisualSpeedEstimator._road_region(
            gray, calibration, road_mask, dynamic_boxes, road_polygon,
        )
        # Give weak-but-trackable near/middle regions a candidate budget
        # even when a large, high-contrast feature dominates another region.
        response = cv2.cornerEigenValsAndVecs(gray, blockSize=7, ksize=3)
        orb = cv2.ORB_create(nfeatures=320, scaleFactor=1.2, nlevels=6, fastThreshold=7)
        keypoints = sorted(orb.detect(gray, mask), key=lambda item: item.response, reverse=True)
        selected: list[tuple[float, float]] = []
        for x0, y0, x1, y1 in VisualSpeedEstimator._road_cells(width, height):
            cell_mask = mask[y0:y1, x0:x1]
            if not np.any(cell_mask) or min(cell_mask.shape) < 7:
                continue
            corners = cv2.goodFeaturesToTrack(
                gray[y0:y1, x0:x1], maxCorners=48, qualityLevel=.003,
                minDistance=4, mask=cell_mask, blockSize=7,
            )
            candidates = [] if corners is None else [
                (float(x + x0), float(y + y0)) for x, y in corners.reshape(-1, 2)
            ]
            candidates.extend(kp.pt for kp in keypoints
                              if x0 <= kp.pt[0] < x1 and y0 <= kp.pt[1] < y1)
            cell_points: list[tuple[float, float]] = []
            for x, y in candidates:
                ix, iy = int(round(x)), int(round(y))
                if not (0 <= ix < width and 0 <= iy < height and mask[iy, ix]):
                    continue
                l1, l2 = response[iy, ix, :2]
                if min(l1, l2) / max(l1, l2, 1e-8) < .055:
                    continue
                if all((x - px) ** 2 + (y - py) ** 2 >= 36 for px, py in cell_points):
                    cell_points.append((x, y))
                if len(cell_points) >= 40:
                    break
            selected.extend(cell_points)
        return np.asarray(selected, dtype=np.float32).reshape(-1, 1, 2) if selected else None

    @staticmethod
    def _invalid(reason: str, **extra: Any) -> dict[str, Any]:
        return {"valid": False, "speed_kmh": None, "raw_speed_kmh": None,
                "confidence": 0.0, "reason": reason, **extra}
