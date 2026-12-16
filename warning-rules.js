/* User mode simulation rules. Distances and speeds come from the existing APIs. */
(function (root) {
  'use strict';

  const SPEED_MAX_AGE = 0.9;
  const RED_SPEED_MAX_AGE = 0.45;
  const RED_ADVISORY_KMH = 30;
  const RED_RISK_KMH = 20;
  const RANGE_MAX_AGE = 0.65;
  const SIGNAL_MAX_AGE = 0.65;
  const MIN_RANGE_CONFIDENCE = 0.5;
  const EPSILON = 1e-6;

  function sameSignal(a, b) {
    return Math.abs(a.x - b.x) < Math.max(.05, a.width, b.width)
      && Math.abs(a.y - b.y) < Math.max(.11, 2 * a.height, 2 * b.height)
      && b.width >= .75 * a.width && b.width <= 1.65 * a.width;
  }

  function brakingRate(samples) {
    if (samples.length < 3 || samples.at(-1).time - samples[0].time < .35 - EPSILON) return 0;
    const meanT = samples.reduce((sum, s) => sum + s.time, 0) / samples.length;
    const mean = samples.reduce((sum, s) => sum + s.metresPerSecond, 0) / samples.length;
    let xy = 0, xx = 0, yy = 0;
    for (const s of samples) {
      const dt = s.time - meanT, dv = s.metresPerSecond - mean;
      xy += dt * dv; xx += dt * dt; yy += dv * dv;
    }
    const deceleration = -xy / xx;
    return deceleration >= 1.5 && xy * xy >= .6 * xx * yy ? deceleration : 0;
  }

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
    let redBox = null;
    let speedSamples = [];
    let lastFollowingSpeed = null;

    function reset() {
      suspend();
      previousTime = previousSource = null;
      lastFollowingSpeed = null;
    }

    function update({ time, sourceName, signal, speed, geometry, stopLine }) {
      if (!Number.isFinite(time) || !sourceName) {
        reset();
        return { red: false, approach: false, following: false, stopDistanceM: null, signalState: 'unknown' };
      }
      if (sourceName !== previousSource || (previousTime !== null && time < previousTime - EPSILON)) reset();
      previousSource = sourceName;
      previousTime = time;

      const hasSpeed = fresh(speed, time, SPEED_MAX_AGE) && Number.isFinite(speed.kmh) && speed.kmh >= 0;
      if (hasSpeed && (!lastFollowingSpeed || speed.time >= lastFollowingSpeed.time)) {
        lastFollowingSpeed = speed;
      }
      const metresPerSecond = hasSpeed ? speed.kmh / 3.6 : null;
      const hasRange = fresh(geometry, time, RANGE_MAX_AGE);
      const hasRedSpeed = hasSpeed && fresh(speed, time, RED_SPEED_MAX_AGE);
      const recentKmh = hasRedSpeed && Number.isFinite(speed.rawKmh) && speed.rawKmh >= 0
        ? speed.rawKmh : speed?.kmh;
      // Use the lower reading so a lagging smoothed speed or a single high raw sample
      // cannot trigger a red-light warning on its own.
      const redSpeedKmh = hasRedSpeed ? Math.min(recentKmh, speed.kmh) : 0;
      const redSpeedMps = redSpeedKmh / 3.6;
      speedSamples = speedSamples.filter(sample => time - sample.time <= .9);
      if (hasRedSpeed && (!speedSamples.length || speed.time > speedSamples.at(-1).time + EPSILON)) {
        speedSamples.push({ time: speed.time, metresPerSecond: recentKmh / 3.6 });
      }
      if (redSpan && time - redSpan.last > SIGNAL_MAX_AGE + EPSILON) {
        redSpan = redBox = null;
      }
      let signalState = 'unknown';
      if (fresh(signal, time, SIGNAL_MAX_AGE)) {
        const color = signal.color ?? (signal.red === true ? 'red' : signal.red === false ? 'green' : 'unknown');
        if (color === 'green' || color === 'amber') {
          redSpan = redBox = null;
          signalState = color;
        } else if (color === 'unknown' && signal.box && redBox && !sameSignal(redBox, signal.box)) {
          redSpan = redBox = null;
        } else if (color === 'red' && (!redSpan || signal.time > redSpan.last + EPSILON)) {
          if (signal.box) {
            if (redBox && !sameSignal(redBox, signal.box)) redSpan = null;
            redBox = signal.box;
          }
          redSpan = confirmedSpan(redSpan, true, signal.time, SIGNAL_MAX_AGE);
        }
      }
      if (redSpan && redSpan.last - redSpan.start >= .12 - EPSILON) signalState = 'red';
      const redConfirmed = redSpan && redSpan.last - redSpan.start >= 1.5 - EPSILON;
      const distance = fresh(stopLine, time, RANGE_MAX_AGE) && trustedRange(stopLine.distanceM, stopLine.confidence)
        ? stopLine.distanceM - Math.max(0, time - stopLine.time) * (hasRedSpeed ? redSpeedMps : metresPerSecond ?? 0) : null;
      const stopDistanceM = distance > 0 ? distance : null;
      const deceleration = brakingRate(speedSamples);
      const brakingDistance = redSpeedMps ** 2 / (2 * (deceleration || 3.5));
      const stoppingDistance = brakingDistance + (deceleration ? 0 : 0.8 * redSpeedMps);
      const red = Boolean(redConfirmed && redSpeedKmh >= RED_RISK_KMH && stopDistanceM !== null
        && stopDistanceM <= stoppingDistance && stopDistanceM / redSpeedMps <= 2.5);
      const approach = !red && signalState === 'red' && redSpeedKmh >= RED_ADVISORY_KMH && !deceleration;

      const followingSpeedKmh = lastFollowingSpeed?.kmh ?? 0;
      const followTooClose = followingSpeedKmh >= 20 && hasRange
        && trustedRange(geometry.frontDistanceM, geometry.frontConfidence)
        && geometry.frontDistanceM < 2 * followingSpeedKmh / 3.6;
      followSpan = confirmedSpan(followSpan, followTooClose, geometry?.time, RANGE_MAX_AGE);
      const following = Boolean(followSpan && followSpan.last - followSpan.start >= 0.4 - EPSILON);
      return { red, approach, following, stopDistanceM, signalState };
    }

    function suspend() {
      redSpan = followSpan = null;
      redBox = null;
      speedSamples = [];
    }

    return { update, reset, suspend };
  }

  const api = { createRoadWarnings };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RoadGuardWarnings = api;
}(globalThis));
