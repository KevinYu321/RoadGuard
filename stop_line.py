"""Find transverse stop markings on a calibrated road plane."""
from __future__ import annotations

import cv2
import numpy as np

from geometry import RoadGeometry


def measure_stop_line(image: np.ndarray, calibration: dict, vehicles: list[dict]) -> dict:
    """Return distance and visible endpoints in the submitted image coordinates."""
    geometry = RoadGeometry.from_calibration(calibration)
    if not geometry.valid:
        return {"valid": False, "reason": geometry.reason}

    height, width = image.shape[:2]
    try:
        native_width, native_height = float(calibration["frame_width"]), float(calibration["frame_height"])
    except (TypeError, KeyError, ValueError):
        return {"valid": False, "reason": "影片校正尺寸無效"}
    if not np.isfinite([native_width, native_height]).all() or min(native_width, native_height) <= 0:
        return {"valid": False, "reason": "影片校正尺寸無效"}

    near = geometry.project((native_width / 2, native_height * .96))
    if near is None:
        return {"valid": False, "reason": "道路校正無效"}
    centre = near[0]
    scale = 32  # pixels per metre in the bird's-eye view
    half_width, depth = 2.65, 45
    size = (round(2 * half_width * scale), depth * scale)
    image_to_ground = geometry.h @ np.diag([native_width / width, native_height / height, 1.])
    # Limit extrapolation at the horizon, where a one-pixel error can
    # move a distant marking several metres.
    transform = np.array([[scale, 0, scale * (half_width - centre)],
                          [0, scale, 0], [0, 0, 1.]]) @ image_to_ground
    mask = np.full((height, width), 255, np.uint8)
    for box in vehicles:
        x, y, w, h = (float(box[key]) for key in ("x", "y", "w", "h"))
        cv2.rectangle(mask, (int(x), int(y)), (round(x + w), round(y + h)), 0, -1)
    pavement = cv2.warpPerspective(image, transform, size)
    usable = cv2.warpPerspective(mask, transform, size, flags=cv2.INTER_NEAREST)
    hls = cv2.cvtColor(pavement, cv2.COLOR_BGR2HLS)
    light = hls[:, :, 1]
    local = cv2.blur(light, (1, 2 * scale + 1))
    paint = (light >= 105) & (light.astype(np.int16) >= local.astype(np.int16) + 16) & (hls[:, :, 2] < 115)
    paint &= usable != 0
    mark = paint.astype(np.uint8) * 255
    joined = cv2.morphologyEx(mark, cv2.MORPH_CLOSE, np.ones((1, 5), np.uint8))
    lines = cv2.HoughLinesP(joined, 1, np.pi / 180, 38,
                            minLineLength=round(1.65 * scale), maxLineGap=round(.22 * scale))
    candidates = []
    middle = half_width * scale
    if lines is not None:
        for x1, y1, x2, y2 in lines.reshape(-1, 4):
            if x2 < x1:
                x1, x2, y1, y2 = x2, x1, y2, y1
            if x2 - x1 < 1.65 * scale or not x1 + 8 <= middle <= x2 - 8:
                continue
            slope = (y2 - y1) / (x2 - x1)
            if abs(slope) > .24:
                continue
            row = y1 + (middle - x1) * slope
            if not .65 * scale <= row <= (depth - 2) * scale:
                continue
            xx = np.arange(x1, x2 + 1)
            yy = np.rint(y1 + (xx - x1) * slope).astype(int)
            coverage = float(np.mean(paint[yy, xx]))
            if coverage < .80:
                continue
            # A transverse marking must be narrow in the direction of
            # travel. Measure the stripe around this fitted row so a long
            # crosswalk bar or a bright patch of pavement cannot qualify.
            sample_rows = yy[None, :] + np.arange(-30, 31)[:, None]
            in_bounds = (sample_rows >= 0) & (sample_rows < size[1])
            profile = np.mean(paint[sample_rows.clip(0, size[1] - 1), xx] & in_bounds, axis=1)
            offsets = np.flatnonzero(profile >= .48) - 30
            if offsets.size < 3 or offsets[-1] - offsets[0] > .8 * scale:
                continue
            centre_offset = float(np.median(offsets))
            score = min(1., (x2 - x1) / (2.4 * scale)) * coverage
            candidates.append((row + centre_offset, score,
                               [[x1, y1 + centre_offset], [x2, y2 + centre_offset]]))
    if not candidates:
        return {"valid": False, "reason": "未偵測到停止線"}

    best = max(candidate[1] for candidate in candidates)
    row, score, endpoints = min((c for c in candidates if c[1] >= .8 * best), key=lambda c: c[0])
    projected = cv2.perspectiveTransform(np.array([endpoints], np.float32), np.linalg.inv(transform))[0]
    return {"valid": True, "distance_m": round(float(row / scale), 2),
            "confidence": round(float(score * geometry.confidence), 3), "endpoints": projected.round(1).tolist(),
            "source": "automatic"}
