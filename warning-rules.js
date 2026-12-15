/* User mode simulation rules. Distances and speeds come from the existing APIs. */
(function (root) {
  'use strict';

  const SPEED_MAX_AGE = 0.9;
  const RANGE_MAX_AGE = 0.65;
  const SIGNAL_MAX_AGE = 0.65;
  const MIN_RANGE_CONFIDENCE = 0.5;
  const EPSILON = 1e-6;

  function fresh(sample, now, maxAge) {
    return Number.isFinite(sample?.time) && now - sample.time >= -EPSILON
      && now - sample.time <= maxAge + EPSILON;
  }

  function confirmedSpan(span, condition, time, maxGap) {
    if (!condition) return null;
    if (!span || time < span.last - EPSILON || time - span.last > maxGap + EPSILON) {
      return { start: time, last: time };
    }
    return { start: span.start, last: Math.max(time, span.last) };
  }

  function trustedRange(distance, confidence) {
    return Number.isFinite(distance) && distance > 0 && confidence >= MIN_RANGE_CONFIDENCE;
  }

  function createRoadWarnings() {
    let redSpan = null;
    let followSpan = null;
    let previousTime = null;
    let previousSource = null;

    function reset() {
      redSpan = followSpan = null;
      previousTime = previousSource = null;
    }

    function update({ time, sourceName, signal, speed, geometry, stopLine }) {
      if (!Number.isFinite(time) || !sourceName) {
        reset();
        return { red: false, following: false, stopDistanceM: null };
      }
      if (sourceName !== previousSource || (previousTime !== null && time < previousTime - EPSILON)) reset();
      previousSource = sourceName;
      previousTime = time;

      const hasSpeed = fresh(speed, time, SPEED_MAX_AGE) && Number.isFinite(speed.kmh) && speed.kmh >= 0;
      const metresPerSecond = hasSpeed ? speed.kmh / 3.6 : null;
      const hasRange = fresh(geometry, time, RANGE_MAX_AGE);
      const redObserved = fresh(signal, time, SIGNAL_MAX_AGE) && signal.red === true;
      redSpan = confirmedSpan(redSpan, redObserved, signal?.time, SIGNAL_MAX_AGE);
      const redConfirmed = redSpan && redSpan.last - redSpan.start >= 1.5 - EPSILON;
      const distance = fresh(stopLine, time, RANGE_MAX_AGE) && trustedRange(stopLine.distanceM, stopLine.confidence)
        ? stopLine.distanceM - Math.max(0, time - stopLine.time) * (metresPerSecond ?? 0) : null;
      const stopDistanceM = distance > 0 ? distance : null;
      const stoppingDistance = hasSpeed ? 0.8 * metresPerSecond + (metresPerSecond ** 2) / (2 * 3.5) : 0;
      const red = Boolean(redConfirmed && hasSpeed && speed.kmh >= 10 && stopDistanceM !== null
        && stopDistanceM <= stoppingDistance && stopDistanceM / metresPerSecond <= 2.5);

      const followTooClose = hasSpeed && speed.kmh >= 20 && hasRange
        && trustedRange(geometry.frontDistanceM, geometry.frontConfidence)
        && geometry.frontDistanceM < 2 * metresPerSecond;
      followSpan = confirmedSpan(followSpan, followTooClose, geometry?.time, RANGE_MAX_AGE);
      const following = Boolean(followSpan && followSpan.last - followSpan.start >= 0.4 - EPSILON);
      return { red, following, stopDistanceM };
    }

    function suspend() {
      redSpan = followSpan = null;
    }

    return { update, reset, suspend };
  }

  const api = { createRoadWarnings };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RoadGuardWarnings = api;
}(globalThis));
