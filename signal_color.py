"""Classify signal colour in the same decoded image used for detection."""

import numpy as np


def measure_signal_color(image: np.ndarray, box: dict) -> dict:
    height, width = image.shape[:2]
    left = max(0, int(np.floor(box["x"])))
    top = max(0, int(np.floor(box["y"])))
    right = min(width, int(np.ceil(box["x"] + box["w"])))
    bottom = min(height, int(np.ceil(box["y"] + box["h"])))
    if right <= left or bottom <= top:
        return {"state": "unknown", "red": 0., "green": 0.}
    pixels = image[top:bottom, left:right].astype(np.float32)
    blue, green, red = pixels.transpose(2, 0, 1)
    bright = (pixels.max(axis=2) > 125) & (np.ptp(pixels, axis=2) > 45)
    counts = {
        "red": np.count_nonzero(bright & (red > 1.28 * green) & (red > 1.28 * blue)),
        "green": np.count_nonzero(bright & (green > 1.15 * red) & (green > 1.1 * blue)),
        "amber": np.count_nonzero(bright & (green >= red / 1.28) & (red >= green)
                                  & (green > 1.25 * blue)),
    }
    total = max(1, np.count_nonzero(bright))
    state = max(counts, key=counts.get)
    count = counts[state]
    if count < 2 or count / total <= .20 or any(count <= 1.15 * n for k, n in counts.items() if k != state):
        state = "unknown"
    return {"state": state, "red": round(float(counts["red"] / total), 3),
            "green": round(float(counts["green"] / total), 3)}
