"""Ground-plane displacement from matching several independent pavement patches."""
from __future__ import annotations

import cv2
import numpy as np


PIXELS_PER_METRE = 24


def match_road_patches(
    old: np.ndarray, new: np.ndarray, old_mask: np.ndarray, new_mask: np.ndarray,
    homography: np.ndarray, ground_points: np.ndarray, dt: float, *,
    allow_sparse: bool = False, large: bool = False,
) -> tuple[float, int, float] | None:
    """Return longitudinal metres, agreeing patch count, and correlation quality."""
    scale = 48 if large else PIXELS_PER_METRE
    centre_x = float(np.median(ground_points[:, 0]))
    nearest = float(np.min(ground_points[:, 1]))
    span = float(np.ptp(ground_points[:, 1]))
    if span < 3:
        return None
    depth = min(18., 1.8 * span) if large else min(16., 1.4 * span)
    half_width = 3.4 if large else 3.1
    transform = np.array([[scale, 0, scale * (half_width - centre_x)],
                          [0, scale, -scale * nearest], [0, 0, 1.]]) @ homography
    size = (round(2 * half_width * scale), round(depth * scale))
    a = cv2.warpPerspective(old, transform, size)
    b = cv2.warpPerspective(new, transform, size)
    ma = cv2.warpPerspective(old_mask, transform, size, flags=cv2.INTER_NEAREST)
    mb = cv2.warpPerspective(new_mask, transform, size, flags=cv2.INTER_NEAREST)
    coverage_sum = cv2.integral((mb != 0).astype(np.uint8), sdepth=cv2.CV_32S)
    edge = _crosswise_road_edge(a, b, ma, mb, scale, dt) if large else None
    # Use a local high-pass response to tolerate brightness changes between
    # frames. It also reduces the influence of broad shadows.
    # A wider filter keeps diffuse edges and contours of larger road objects.
    a, b = a.astype(np.float32), b.astype(np.float32)
    sigma = 10. if large else 2.
    a = a - cv2.GaussianBlur(a, (0, 0), sigma)
    b = b - cv2.GaussianBlur(b, (0, 0), sigma)
    width, height = (40, 56) if large else (round(.85 * scale), round(1.1 * scale))
    sideways = round((.65 if large else .8) * scale)
    max_forward = min(round(25 * dt * scale), size[1] - height)
    if max_forward < 1:
        return None
    matches: list[tuple[float, float, float, int, int]] = []
    if large:
        x_positions = range(55, size[0] - width - 42, 30)
        y_positions = range(150, size[1] - height + 1, 35)
    else:
        x_positions = range(0, size[0] - width + 1, width)
        y_positions = range(round(2.2 * scale), size[1] - height + 1, height)
    std_floor, peak_floor, margin = (.85, .67, .10) if large else (1.7, .56, .07)
    for y in y_positions:
        y0, y1 = max(0, y - max_forward), min(size[1], y + height + 2)
        for x in x_positions:
            if np.count_nonzero(ma[y:y+height, x:x+width]) < .98 * width * height:
                continue
            patch = a[y:y+height, x:x+width]
            patch_std = float(patch.std())
            if patch_std < std_floor:
                continue
            # A long uninterrupted line can look the same after sliding along
            # it. Require visible structure in the direction being measured.
            if large and float(np.diff(patch, axis=0).std()) < .08 * patch_std:
                continue
            x0, x1 = max(0, x-sideways), min(size[0], x+width+sideways)
            scores = cv2.matchTemplate(b[y0:y1, x0:x1], patch, cv2.TM_CCOEFF_NORMED)
            coverage = (coverage_sum[y0+height:y1+1, x0+width:x1+1]
                        - coverage_sum[y0:y1-height+1, x0+width:x1+1]
                        - coverage_sum[y0+height:y1+1, x0:x1-width+1]
                        + coverage_sum[y0:y1-height+1, x0:x1-width+1])
            scores[coverage < .98 * width * height] = -1
            _, peak, _, (px, py) = cv2.minMaxLoc(scores)
            if peak < peak_floor:
                continue
            radius = round(.23 * scale)
            scores[max(0, py-radius):py+radius+1, max(0, px-radius):px+radius+1] = -1
            if peak - float(scores.max()) < margin:
                continue
            matches.append(((y - (py+y0)) / scale, (x - (px+x0)) / scale, peak, x, y))
    if not matches:
        return edge
    candidates = np.asarray(matches)
    if allow_sparse:
        # The caller also requires a matching LK track and agreement across
        # different reference frames before using these sparse matches.
        candidates = candidates[(candidates[:, 0] >= .25) & (candidates[:, 2] >= .80)]
    if len(candidates) < (2 if large else 1 if allow_sparse else 3):
        return edge
    clusters = []
    for forward, lateral in candidates[:, :2]:
        agrees = (np.abs(candidates[:, 0] - forward) <= max(.32, .11 * forward)) & \
                 (np.abs(candidates[:, 1] - lateral) <= .34)
        clusters.append(candidates[agrees])
    best = max(clusters, key=lambda group: (len(group), float(np.median(group[:, 2]))))
    if len(best) < .40 * len(candidates):
        return edge
    if large and (len(best) < 2 or max(np.ptp(best[:, 3]), np.ptp(best[:, 4])) < 30):
        return edge
    if not large and not allow_sparse and (len(best) < 3 or len(np.unique(best[:, 4])) < 2
                                          or len(np.unique(best[:, 3])) < 2):
        return None
    forward = float(np.median(best[:, 0]))
    if forward < .25:
        return edge
    if edge is not None and abs(forward - edge[0]) > max(.35, .20 * max(forward, edge[0])):
        return None
    return forward, len(best), float(np.median(best[:, 2]))


def _crosswise_road_edge(
    old: np.ndarray, new: np.ndarray, old_mask: np.ndarray, new_mask: np.ndarray, scale: int, dt: float,
) -> tuple[float, int, float] | None:
    """Match a broad transverse edge across adjacent strips in the ego corridor."""
    rows, cols = old.shape
    strip_width = round(.56 * scale)
    left = cols // 2 - 2 * strip_width
    profiles = []
    for image, mask in ((old, old_mask), (new, new_mask)):
        edges = []
        for x in range(left, left + 4 * strip_width, strip_width):
            region = np.s_[:, x:x + strip_width]
            profile = np.median(image[region], axis=1).astype(np.float32)
            smooth = cv2.GaussianBlur(profile[:, None], (1, 37), sigmaX=1, sigmaY=6).ravel()
            usable = np.all(mask[region] > 0, axis=1)
            gradient = np.zeros(rows, np.float32)
            gradient[3:-3] = smooth[:-6] - smooth[6:]
            usable = cv2.erode(usable.astype(np.uint8)[:, None], np.ones((37, 1), np.uint8)).ravel()
            gradient[(usable == 0)] = 0
            gradient[:round(2.2 * scale)] = 0
            gradient[-22:] = 0
            y = int(np.argmax(gradient))
            strength = float(gradient[y])
            gradient[max(0, y - 22):y + 23] = 0
            edges.append((y, strength) if strength >= 4. and strength >= 1.22 * gradient.max() else None)
        profiles.append(edges)
    shifts = []
    for a, b in zip(*profiles):
        if a is not None and b is not None and .55 * scale <= a[0] - b[0] <= 25 * dt * scale:
            if .56 <= a[1] / b[1] <= 1.8:
                shifts.append((a[0] - b[0]) / scale)
    if len(shifts) < 3 or np.ptp(shifts) > .44:
        return None
    return float(np.median(shifts)), len(shifts), .72
