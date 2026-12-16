const DRIVER_ALERT_CUES = {
  red: {
    type: 'square', gain: .26,
    notes: [[0, .065, 1040], [.09, .065, 1470], [.18, .065, 1040],
      [.27, .065, 1470], [.36, .09, 1560]],
  },
  yellow: { type: 'sine', gain: .36, notes: [[0, .18, 660], [.31, .24, 480]] },
  lane: { type: 'triangle', gain: .32, notes: [[0, .38, 450, 890]] },
  following: { type: 'triangle', gain: .36, notes: [[0, .075, 240], [.14, .075, 240], [.34, .23, 290]] },
};

function createDriverAlertAudio() {
  let context;
  const queue = [];
  let active = null;

  async function unlock() {
    try {
      context ??= new AudioContext();
      if (context.state !== 'running') await context.resume();
    } catch (_) { /* The visual warning still works without system audio. */ }
  }

  async function playCue({ type, gain, notes }, signal) {
    if (context?.state !== 'running') {
      await Promise.race([unlock(), new Promise(resolve => setTimeout(resolve, 350))]);
    }
    if (signal.aborted || context?.state !== 'running') return;

    await new Promise(resolve => {
      const start = context.currentTime + .02;
      const oscillators = new Set();
      function finish() {
        signal.removeEventListener('abort', interrupt);
        resolve();
      }
      function interrupt() {
        const stop = context.currentTime + .008;
        for (const oscillator of oscillators) oscillator.stop(stop);
        finish();
      }
      signal.addEventListener('abort', interrupt, { once: true });
      for (const [offset, duration, frequency, endFrequency] of notes) {
        const at = start + offset;
        const oscillator = context.createOscillator();
        const volume = context.createGain();
        oscillator.type = type;
        oscillator.frequency.setValueAtTime(frequency, at);
        if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, at + duration);
        volume.gain.setValueAtTime(0, at);
        volume.gain.linearRampToValueAtTime(gain, at + .012);
        volume.gain.setValueAtTime(gain, at + duration * .42);
        volume.gain.exponentialRampToValueAtTime(.001, at + duration);
        oscillator.connect(volume).connect(context.destination);
        oscillators.add(oscillator);
        oscillator.onended = () => {
          oscillators.delete(oscillator);
          oscillator.disconnect();
          volume.disconnect();
          if (!oscillators.size) finish();
        };
        oscillator.start(at);
        oscillator.stop(at + duration);
      }
    });
  }

  async function drain() {
    if (active || !queue.length) return;
    const job = queue.shift();
    active = new AbortController();
    try {
      await playCue(DRIVER_ALERT_CUES[job.kind], active.signal);
    } catch (_) { /* Audio errors must not block the next alert. */ }
    finally {
      active = null;
      job.resolve();
      drain();
    }
  }

  function play(kind) {
    return new Promise(resolve => {
      const job = { kind, resolve };
      if (kind === 'red') {
        // A yellow reminder still waiting to play is obsolete when the risk escalates.
        const yellowIndex = queue.findIndex(item => item.kind === 'yellow');
        if (yellowIndex !== -1) queue.splice(yellowIndex, 1)[0].resolve();
        queue.unshift(job);
        active?.abort();
      } else queue.push(job);
      drain();
    });
  }

  return { unlock, play };
}

function createDriverAlert(play, now = () => performance.now()) {
  const quietDuration = 650;
  const levels = { warn: 1, danger: 2 };
  let displayed = null;
  let soundsPending = 0;
  let quietSince = null;

  return level => {
    if (level) {
      quietSince = null;
      if (!displayed || levels[level] > levels[displayed]) {
        displayed = level;
        soundsPending++;
        Promise.resolve().then(() => play(level)).catch(() => {}).finally(() => { soundsPending--; });
      }
    } else if (displayed) {
      quietSince ??= now();
      if (!soundsPending && now() - quietSince >= quietDuration) displayed = null;
    }
    return displayed;
  };
}

if (typeof module === 'object' && module.exports) {
  module.exports = { createDriverAlert, createDriverAlertAudio };
}
