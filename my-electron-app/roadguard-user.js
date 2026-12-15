const $ = id => document.getElementById(id);
function setText(id, text) {
  RoadGuardLanguage.setText($(id), text);
}
const player = $('player');
const canvas = $('overlay');
const context = canvas.getContext('2d');
const channel = new BroadcastChannel('roadguard-video-sync-v1');
const warnings = RoadGuardWarnings.createRoadWarnings();
const LANE_CONFIRM_SECONDS = 0.5;
const LANE_MAX_GAP_SECONDS = 0.4;
const SPEED_HOLD_SECONDS = 2;
const requestState = {
  traffic: { interval: 150, age: 0.5, quality: 0.76, canvas: document.createElement('canvas') },
  lane: { interval: 120, age: LANE_MAX_GAP_SECONDS, quality: 0.70, canvas: document.createElement('canvas') },
  speed: { interval: 90, age: 0.6, quality: 0.90, canvas: document.createElement('canvas') },
};
const displayedWarnings = { red: false, following: false, lane: false };
const speedSession = `user-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let calibration = readCalibration();
let signal, geometry, stopLine, speed, lane, vehicles, overlay;
let activeSource = null, sourceUrl = null, sourceRevision = 0, frameRevision = 0;
let lastSync = 0, remoteUpdate = false, sourceLoading = false, warming = false;
let laneDepartureSince = null;
let speedResetPending = true;

function readCalibration() {
  try { return JSON.parse(localStorage.getItem('roadguard-calibration') || '{}') || {}; }
  catch (_) { return {}; }
}

function logWarning(text) {
  const li = document.createElement('li');
  li.className = 'danger';
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
  RoadGuardLanguage.setText(li, text, `[${time}] `);
  $('alertList').prepend(li);
  while ($('alertList').children.length > 50) $('alertList').lastChild.remove();
}

function setWarning(key, active, text) {
  if (active && !displayedWarnings[key]) logWarning(text);
  displayedWarnings[key] = active;
}

function renderWarnings(red = false, following = false, stopDistanceM = null) {
  const sourceName = activeSource ? RoadGuardVideo.identifier(activeSource) : null;
  const calibrated = (calibration.ground_correspondences?.length ?? 0) >= 6;
  setWarning('red', red, '即將闖紅燈，請減速並在停止線前停車');
  $('alertBanner').className = `banner ${red ? 'danger' : 'safe'}`;
  const icon = red ? 'icons/red-light.svg' : 'icons/safe.svg';
  if ($('alertIcon').getAttribute('src') !== icon) $('alertIcon').src = icon;
  setText('alertText', red ? '即將闖紅燈，請減速並在停止線前停車' : '目前無紅燈警示');
  setText('redHint', stopDistanceM !== null ? `停止線距離 ${stopDistanceM.toFixed(1)} m` :
    sourceName && !calibrated ? '請在 Debug mode 完成道路校正' :
      signal?.red && !player.paused ? '未偵測到停止線' : '');
  setWarning('following', following, '跟車太近，請拉開與前車的距離');
  $('followingBanner').className = `lane-banner ${following ? 'danger' : 'safe'}`;
  setText('followingText', following ? '未保持安全距離，請拉開與前車的距離' :
    sourceName && !calibrated ? '需先完成道路校正' : '目前無跟車警示');
}

function renderLane() {
  const laneFresh = !player.paused && lane && player.currentTime - lane.time <= LANE_MAX_GAP_SECONDS;
  const status = laneFresh ? lane.status : null;
  const departure = status === 'departure' && laneDepartureSince !== null &&
    lane.time - laneDepartureSince >= LANE_CONFIRM_SECONDS - 1e-6;
  const offset = laneFresh && Number.isFinite(lane.offset) ? `（偏移 ${lane.offset > 0 ? '+' : ''}${lane.offset}）` : '';
  setWarning('lane', departure, '車道偏移警示');
  $('laneBanner').className = `lane-banner ${departure ? 'danger' : status === 'safe' ? 'safe' : 'checking'}`;
  setText('laneText', departure ? `車道偏移，請修正方向${offset}` :
    status === 'safe' ? `車道內${offset}` : status === 'departure' ? '正在確認車道狀態' : '等待車道分析');
  if (!laneFresh) laneDepartureSince = null;
}

function renderSpeed() {
  const age = speed ? player.currentTime - speed.time : Infinity;
  const available = age >= -0.05 && age <= SPEED_HOLD_SECONDS;
  setText('speedValue', available ? `${speed.kmh.toFixed(1)} km/h` : '暫不輸出');
  setText('speedHint', (calibration.ground_correspondences?.length ?? 0) < 6
    ? '請在 Debug mode 完成道路校正' : available && age > 0.6 ? '上一筆有效估速' : '');
}

function refreshWarnings() {
  renderSpeed();
  renderLane();
  if (player.paused || player.seeking || sourceLoading || !activeSource) {
    renderWarnings();
    return;
  }
  const { red, following, stopDistanceM } = warnings.update({
    time: player.currentTime,
    sourceName: RoadGuardVideo.identifier(activeSource),
    signal,
    speed,
    geometry,
    stopLine,
  });
  renderWarnings(red, following, stopDistanceM);
}

function draw() {
  const width = player.clientWidth, height = player.clientHeight;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.clearRect(0, 0, width, height);
  if (!overlay || player.paused || player.currentTime - overlay.time > requestState.traffic.age ||
      !width || !height || !player.videoWidth || !player.videoHeight) return;
  const scale = Math.min(width / player.videoWidth, height / player.videoHeight);
  const padX = (width - scale * player.videoWidth) / 2;
  const padY = (height - scale * player.videoHeight) / 2;
  context.lineWidth = 3;
  context.strokeStyle = '#ff4d4f';
  for (const box of overlay.boxes) {
    context.strokeRect(padX + box.x * scale, padY + box.y * scale, box.w * scale, box.h * scale);
  }
}

function resetAnalysis() {
  frameRevision++;
  for (const stream of Object.values(requestState)) stream.started = -Infinity;
  warnings.reset();
  laneDepartureSince = null;
  signal = geometry = stopLine = lane = vehicles = overlay = null;
  speed = null;
  speedResetPending = true;
  refreshWarnings();
  draw();
}

function scaleBoxes(boxes, sx, sy) {
  return (boxes || []).map(box => ({ ...box, x: box.x * sx, y: box.y * sy, w: box.w * sx, h: box.h * sy }));
}

function currentLanePolygon(time) {
  if (lane?.lane_polygon?.length === 4 && Math.abs(time - lane.time) <= LANE_MAX_GAP_SECONDS) return lane.lane_polygon;
  if (calibration.manual_lane?.length === 4) return calibration.manual_lane.map(({ x, y }) => [x, y]);
  return [];
}

function pickEgoSignal(boxes) {
  const w = player.videoWidth, h = player.videoHeight;
  const lineAt = (a, b, y) => Math.abs(b.y - a.y) < 1 ? a.x : a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y);
  const manual = calibration.manual_lane;
  return boxes.reduce((best, box) => {
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    let centre = w / 2, half = w * .34;
    if (manual?.length === 4) {
      const left = lineAt(manual[0], manual[1], cy), right = lineAt(manual[3], manual[2], cy);
      if (Number.isFinite(left) && Number.isFinite(right) && Math.abs(right - left) >= 4) {
        centre = (left + right) / 2;
        half = Math.max(32, Math.abs(right - left) * .72);
      }
    }
    const alignment = Math.max(0, 1 - Math.abs(cx - centre) / half);
    const forward = Math.max(0, 1 - Math.abs(cy - h * .46) / (h * .58));
    const size = Math.min(1, Math.sqrt(Math.max(1, box.w * box.h)) / 80);
    const score = alignment * .55 + forward * .16 + size * .09 + Math.min(1, box.confidence || 0) * .20;
    return alignment > 0 && (!best || score > best.score) ? { box, score } : best;
  }, null)?.box;
}

function isRed(frame, box, sx, sy) {
  if (!box) return false;
  const left = Math.max(0, Math.floor(box.x / sx)), top = Math.max(0, Math.floor(box.y / sy));
  const width = Math.min(frame.width - left, Math.ceil(box.w / sx));
  const height = Math.min(frame.height - top, Math.ceil(box.h / sy));
  if (width < 1 || height < 1) return false;
  const { data } = frame.getContext('2d').getImageData(left, top, width, height);
  let red = 0, green = 0, bright = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    if (Math.max(r, g, b) <= 125 || Math.max(r, g, b) - Math.min(r, g, b) <= 45) continue;
    bright++;
    if (r > g * 1.28 && r > b * 1.28) red++;
    if (g > r * 1.15 && g > b * 1.1) green++;
  }
  return red >= 2 && red > bright * .20 && red > green * 1.15;
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

async function requestFrame(name, endpoint, prepare, onResult, onError) {
  const stream = requestState[name];
  const now = performance.now();
  if (stream.busy || now - (stream.started ?? -Infinity) < stream.interval) return;
  const time = player.currentTime, revision = frameRevision;
  const fresh = () => revision === frameRevision && !player.paused && !player.seeking &&
    Math.abs(player.currentTime - time) <= stream.age;
  stream.busy = true;
  stream.started = now;
  try {
    const frame = stream.canvas;
    frame.width = name === 'lane' ? player.videoWidth : Math.min(960, player.videoWidth);
    frame.height = Math.max(1, Math.round(player.videoHeight * frame.width / player.videoWidth));
    frame.getContext('2d').drawImage(player, 0, 0, frame.width, frame.height);
    const blob = await new Promise(resolve => frame.toBlob(resolve, 'image/jpeg', stream.quality));
    if (!blob || !fresh()) return;
    const form = new FormData();
    form.append('frame', blob, 'frame.jpg');
    const sx = player.videoWidth / frame.width, sy = player.videoHeight / frame.height;
    prepare(form, time, sx, sy);
    const result = await requestJson(endpoint, { method: 'POST', body: form });
    if (fresh()) await onResult(result, { frame, time, sx, sy, fresh });
  } catch (error) {
    if (fresh()) onError?.(error, time);
  } finally {
    stream.busy = false;
  }
}

async function updateTraffic(data, { frame, time, sx, sy, fresh }) {
  sx = player.videoWidth / (data.frame_width || frame.width);
  sy = player.videoHeight / (data.frame_height || frame.height);
  const boxes = scaleBoxes(data.detections, sx, sy);
  const ego = pickEgoSignal(boxes);
  vehicles = { boxes: scaleBoxes(data.vehicles, sx, sy), time };
  signal = { red: isRed(frame, ego, sx, sy), time };
  stopLine = data.stop_line?.valid
    ? { distanceM: data.stop_line.distance_m, confidence: data.stop_line.confidence, time } : null;
  overlay = { boxes: ego ? [ego] : [], time };
  RoadGuardLanguage.setText($('status'), '分析中');
  draw();
  refreshWarnings();

  if ((calibration.ground_correspondences?.length ?? 0) < 4) return;
  let result;
  try {
    result = await requestJson('/geometry/measure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        calibration,
        vehicles: vehicles.boxes,
        ego_path_origin: [player.videoWidth / 2, player.videoHeight * .96],
      }),
    });
  } catch (_) {
    if (fresh()) { geometry = null; refreshWarnings(); }
    return;
  }
  if (!fresh()) return;
  geometry = {
    time,
    frontDistanceM: result.ego_vehicle?.distance_m ?? null,
    frontConfidence: result.ego_vehicle?.confidence ?? null,
  };
  refreshWarnings();
}

function onLaneResult(result, { time }) {
  if (result.status === 'departure') {
    if (lane?.status !== 'departure' || time - lane.time > LANE_MAX_GAP_SECONDS || laneDepartureSince === null) {
      laneDepartureSince = time;
    }
  } else laneDepartureSince = null;
  lane = { ...result, time };
  refreshWarnings();
}

function prepareSpeed(form, time, sx, sy) {
  const scaled = {
    ...calibration,
    ground_correspondences: calibration.ground_correspondences.map(row => ({
      ...row, image: { x: row.image.x / sx, y: row.image.y / sy },
    })),
    manual_lane: (calibration.manual_lane || []).map(p => ({ x: p.x / sx, y: p.y / sy })),
  };
  const line = calibration.known_scale_line;
  if (line) scaled.known_scale_line = { x1: line.x1 / sx, y1: line.y1 / sy, x2: line.x2 / sx, y2: line.y2 / sy };
  const road = currentLanePolygon(time).map(([x, y]) => [x / sx, y / sy]);
  const boxes = vehicles && Math.abs(time - vehicles.time) <= requestState.traffic.age ? vehicles.boxes : [];
  form.append('calibration', JSON.stringify(scaled));
  form.append('timestamp_s', String(time));
  form.append('session_id', speedSession);
  form.append('incremental', 'true');
  if (speedResetPending) {
    form.append('reset', 'true');
    speedResetPending = false;
  }
  form.append('road_polygon', JSON.stringify(road));
  form.append('dynamic_boxes', JSON.stringify(scaleBoxes(boxes, 1 / sx, 1 / sy)));
}

function analyse() {
  refreshWarnings();
  draw();
  if (player.paused || player.seeking || sourceLoading || player.readyState < 2 || !player.videoWidth) return;
  if (!warming) requestFrame('traffic', '/detect', form => {
    if ((calibration.ground_correspondences?.length ?? 0) >= 4) {
      form.append('road_calibration', JSON.stringify({ground_correspondences:calibration.ground_correspondences,
        frame_width:player.videoWidth,frame_height:player.videoHeight}));
    }
  }, updateTraffic, error => {
    signal = geometry = stopLine = vehicles = overlay = null;
    RoadGuardLanguage.setText($('status'), `辨識失敗：${error.message}`);
    refreshWarnings();
  });
  requestFrame('lane', '/lane-detect', form => form.append('calibration', JSON.stringify(calibration)), onLaneResult,
    (_, time) => onLaneResult({}, { time }));
  if ((calibration.ground_correspondences?.length ?? 0) >= 6) {
    requestFrame('speed', '/speed-estimate', prepareSpeed, (result, { time }) => {
      if (result.valid && Number.isFinite(result.speed_kmh) && result.speed_kmh >= 0) speed = { kmh: result.speed_kmh, time };
      refreshWarnings();
    }, () => { speedResetPending = true; });
  }
}

function savePlayback() {
  if (activeSource && !sourceLoading) RoadGuardVideo.remember(activeSource, player.currentTime, !player.paused);
}

function sync(payload) {
  if (!remoteUpdate && !sourceLoading) channel.postMessage({ sender: 'user', token: activeSource?.token, ...payload });
}

function syncPlayback(type) {
  savePlayback();
  sync({ type, time: player.currentTime, playing: !player.paused });
}

async function loadSource(source, time = 0, autoplay = false) {
  const revision = ++sourceRevision;
  sourceLoading = true;
  if (activeSource) player.pause();
  resetAnalysis();
  let url;
  try {
    url = await RoadGuardVideo.open(source);
    if (revision !== sourceRevision) {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      return;
    }
    if (sourceUrl?.startsWith('blob:')) URL.revokeObjectURL(sourceUrl);
    activeSource = source;
    sourceUrl = url;
    RoadGuardLanguage.setText($('uploadStatus'), '', source.name);
    RoadGuardLanguage.setText($('placeholder'), '正在載入影片');
    $('placeholder').hidden = false;
    player.onloadedmetadata = () => {
      player.currentTime = Math.min(time, player.duration || 0);
      $('placeholder').hidden = true;
      sourceLoading = false;
      savePlayback();
      if (autoplay) player.play().catch(() => {});
    };
    player.onerror = () => {
      RoadGuardLanguage.setText($('placeholder'), '無法載入影片');
      $('placeholder').hidden = false;
      sourceLoading = false;
    };
    player.src = url;
  } catch (error) {
    if (revision !== sourceRevision) return;
    sourceLoading = false;
    RoadGuardLanguage.setText($('status'), `無法載入影片：${error.message}`);
  }
}

$('chooseVideo').addEventListener('click', async () => {
  try {
    const source = await RoadGuardVideo.pick($('videoInput'));
    if (!source) return;
    RoadGuardVideo.remember(source, 0, false);
    channel.postMessage({ sender: 'user', type: 'source', source, time: 0, playing: false });
    await loadSource(source);
  } catch (error) { RoadGuardLanguage.setText($('status'), `無法選擇影片：${error.message}`); }
});
$('switchMode').addEventListener('click', savePlayback);
player.addEventListener('ratechange', () => { if (player.playbackRate !== 1) player.playbackRate = 1; });
player.addEventListener('play', () => syncPlayback('state'));
player.addEventListener('pause', () => {
  frameRevision++;
  warnings.suspend?.();
  laneDepartureSince = null;
  signal = geometry = stopLine = lane = overlay = null;
  refreshWarnings();
  draw();
  syncPlayback('state');
});
player.addEventListener('seeking', () => { resetAnalysis(); syncPlayback('state'); });
player.addEventListener('timeupdate', () => {
  if (performance.now() - lastSync > 500) {
    lastSync = performance.now();
    syncPlayback('time');
  }
});
channel.onmessage = ({ data }) => {
  if (!data || data.sender === 'user') return;
  if (data.type === 'source' && data.source) {
    loadSource(data.source, data.time, Boolean(data.playing));
    return;
  }
  if (!activeSource || sourceLoading || (data.token && data.token !== activeSource.token)) return;
  remoteUpdate = true;
  if (Number.isFinite(data.time) && Math.abs(player.currentTime - data.time) > .3) player.currentTime = data.time;
  if (data.playing && player.paused) player.play().catch(() => {});
  if (data.playing === false && !player.paused) player.pause();
  // Media events triggered by assigning currentTime/play/pause run asynchronously.
  setTimeout(() => { remoteUpdate = false; }, 150);
};
window.addEventListener('storage', event => {
  if (event.key === 'roadguard-calibration') { calibration = readCalibration(); resetAnalysis(); }
});
window.addEventListener('resize', draw);
window.addEventListener('pagehide', event => {
  savePlayback();
  if (event.persisted) return;
  channel.close();
  if (sourceUrl?.startsWith('blob:')) URL.revokeObjectURL(sourceUrl);
});

async function warmup() {
  warming = true;
  RoadGuardLanguage.setText($('status'), '正在準備號誌辨識');
  try {
    const data = await requestJson('/warmup', { method: 'POST' });
    RoadGuardLanguage.setText($('status'), data.ready ? '模型已就緒' : '號誌模型暖機未完成');
  } catch (error) { RoadGuardLanguage.setText($('status'), `號誌模型暖機失敗：${error.message}`); }
  finally { warming = false; }
}
RoadGuardLanguage.init();
resetAnalysis();
const saved = RoadGuardVideo.saved();
if (saved?.source) loadSource(saved.source, saved.time, Boolean(saved.playing));
warmup();
setInterval(analyse, 50);
