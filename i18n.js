/* Shared UI language for both RoadGuard modes. Keys use the original UI copy. */
const RoadGuardLanguage = (() => {
  const storageKey = 'roadguard-language';
  const english = {
    'RoadGuard｜行車風險模擬器': 'RoadGuard | Driving Risk Simulator',
    'RoadGuard｜使用者模式': 'RoadGuard | Driver Mode',
    '🛵 RoadGuard｜使用者模式': '🛵 RoadGuard | Driver Mode',
    '介面語言': 'Interface language',
    '影片時間軸': 'Video timeline',
    '等待選擇影片': 'Select a video to begin',
    '選擇影片': 'Select video',
    '播放': 'Play',
    '暫停': 'Pause',
    '切換至使用者模式': 'Switch to Driver Mode',
    '切換至 Debug mode': 'Switch to Debug Mode',
    '開啟校正精靈': 'Open calibration',
    '關閉校正精靈': 'Close calibration',
    '選擇影片開始模擬': 'Select a video to start the simulation',
    '未載入': 'No video loaded',
    '即時判定': 'Live assessment',
    '號誌狀態': 'Traffic signal',
    '尚未偵測': 'Awaiting detection',
    '紅燈信心': 'Red-light confidence',
    '接近程度': 'Approach',
    '風險等級': 'Risk level',
    '待分析': 'Awaiting analysis',
    '車道狀態': 'Lane status',
    '車道偏移': 'Lane offset',
    '前車距離': 'Distance to vehicle ahead',
    '需校正': 'Calibration required',
    '停止線距離': 'Distance to stop line',
    '測距可信度': 'Distance confidence',
    '自車速度': 'Estimated speed',
    '速度可信度': 'Speed confidence',
    '效能': 'Performance',
    '分析 FPS': 'Analysis FPS',
    '單幀耗時': 'Frame processing time',
    '道路幾何校正': 'Road calibration',
    '鏡頭離地高度': 'Camera height',
    '例如 1.35': 'e.g. 1.35',
    '已知線段長度': 'Known line length',
    '例如 3.5': 'e.g. 3.5',
    '地面座標 X / Y': 'Ground coordinates X / Y',
    '標示已知線段': 'Mark known line',
    '選填：手動車道 4 點': 'Optional: mark four lane points',
    '採用模型車道建議': 'Use detected lane',
    '新增地面對應點': 'Add ground reference point',
    '為精確測距，請新增至少四個已知 image↔ground 公尺對應點。': 'For distance measurements, add at least four image points with known ground coordinates in metres.',
    '尚未儲存校正。': 'No saved calibration.',
    '儲存校正': 'Save calibration',
    '清除校正': 'Clear calibration',
    '事件紀錄': 'Event log',
    '尚無事件': 'No events yet',
    '停止線': 'Stop line',
    '手動畫道 ✓': 'Manual lane ✓',
    '請先選擇影片。': 'Select a video first.',
    '請先輸入已知線段的實際長度（公尺）。': 'Enter the known line length in metres first.',
    '請先輸入此點的地面 X、Y 座標（公尺）。': 'Enter this point’s ground X and Y coordinates in metres first.',
    '請依序點選已知道路線段的兩端。': 'Select the two endpoints of the known road line.',
    '依序點選車道四點：左上、左下、右下、右上。': 'Select four lane points in order: top left, bottom left, bottom right, top right.',
    '請在影格中點選此已知地面座標的位置。': 'Select the image point that matches these ground coordinates.',
    '已記錄道路尺度線段，請儲存校正。': 'Reference line recorded. Save the calibration.',
    '已記錄手動車道區域，請儲存校正。': 'Manual lane recorded. Save the calibration.',
    '請輸入鏡頭離地高度（公尺）。': 'Enter the camera height in metres.',
    '請至少新增 4 個影像↔地面公尺對應點，才能建立道路平面。': 'Add at least four image-to-ground points to establish the road plane.',
    '校正已儲存於本機瀏覽器。': 'Calibration saved on this device.',
    '要清除目前儲存的道路幾何校正嗎？': 'Clear the saved road calibration?',
    '已清除校正。': 'Calibration cleared.',
    '請先播放影片，等待車道模型取得左右車道線。': 'Play the video and wait for both lane boundaries to be detected.',
    '正在暖機 TensorRT 號誌模型…': 'Warming up the TensorRT traffic-signal model…',
    '模型暖機失敗': 'Model warm-up failed',
    '號誌模型已就緒': 'Traffic-signal model ready',
    '偵測失敗': 'Detection failed',
    '模型不可用': 'Model unavailable',
    '車道偵測失敗': 'Lane detection failed',
    '車輛偵測失敗': 'Vehicle detection failed',
    '幾何量測失敗': 'Distance measurement failed',
    '校正不足': 'Insufficient calibration',
    '行進方向未偵測到前車': 'No vehicle detected in your path',
    '未偵測到停止線': 'No stop line detected',
    '影片校正尺寸無效': 'Invalid video dimensions for calibration',
    '等待新影格': 'Waiting for new frames',
    '速度估計失敗': 'Speed estimation failed',
    '車道偏離': 'Lane departure',
    '車道內': 'In lane',
    '車道不明': 'Lane unknown',
    '暫不輸出': 'Unavailable',
    '大範圍路面比對': 'Large road-patch match',
    '俯視路面備援': 'Bird’s-eye road match',
    '車道偏離警示': 'Lane departure warning',
    '偵測中': 'Detecting',
    '未偵測到': 'Not detected',
    '紅燈': 'Red light',
    '非紅燈': 'Not red',
    '安全': 'Clear',
    '注意紅燈': 'Red light ahead',
    '請減速': 'Slow down',
    '即將闖紅燈': 'Red-light violation risk',
    '等待影片播放': 'Waiting for playback',
    '需要至少 6 個道路校正點': 'At least six road calibration points required',
    '正在載入影片': 'Loading video',
    '無法播放這個影片。': 'This video could not be played.',
    '待機中': 'Idle',
    '尚無影像來源': 'No video selected',
    '預估車速': 'Estimated speed',
    '警告區域': 'Warnings',
    '等待偵測資料': 'Waiting for detections',
    '等待車道分析': 'Waiting for lane analysis',
    '跟車距離': 'Following distance',
    '等待距離分析': 'Waiting for distance estimate',
    '即將闖紅燈，請減速並在停止線前停車': 'Red-light violation risk. Slow down and stop before the line.',
    '目前無紅燈警示': 'No red-light warning',
    '跟車太近，請拉開與前車的距離': 'Following too closely. Increase your distance.',
    '未保持安全距離，請拉開與前車的距離': 'Following too closely. Increase your distance.',
    '需先完成道路校正': 'Road calibration required',
    '目前無跟車警示': 'No following-distance warning',
    '正在確認車道狀態': 'Checking lane status',
    '請在 Debug mode 完成道路校正': 'Complete road calibration in Debug Mode.',
    '上一筆有效估速': 'Last valid speed estimate',
    '分析中': 'Analyzing',
    '無法載入影片': 'Unable to load video',
    '正在準備號誌辨識': 'Preparing traffic-signal detection',
    '模型已就緒': 'Model ready',
    '號誌模型暖機未完成': 'Traffic-signal model is still warming up',
    '找不到已選取的影片，請重新選擇。': 'Selected video not found. Please select it again.',
    '選取影片逾時': 'Video selection timed out',
    '道路校正無效': 'Invalid road calibration',
    '時間戳無效': 'Invalid timestamp',
    '速度估測至少需要 6 個道路校正點': 'Speed estimation requires at least six road calibration points',
    '校正已變更，正在建立速度基準': 'Calibration changed. Establishing a speed baseline',
    '正在建立速度基準': 'Establishing a speed baseline',
    '影格時間差不合理，已重設速度追蹤': 'Frame interval out of range. Speed tracking reset',
    '道路特徵不足': 'Too few road features',
    '無法追蹤道路特徵': 'Road features could not be tracked',
    '正在累積速度位移': 'Measuring displacement for speed estimation',
    '可信道路追蹤點不足': 'Too few reliable road tracking points',
    '路面分區位移缺乏共識': 'Road regions disagree on displacement',
    '道路追蹤離群值過多': 'Too many outliers in road tracking',
    '推估車速超出合理範圍': 'Estimated speed out of range',
    '採用點的一致性不足': 'Insufficient agreement among tracked points',
    '近零速度與路面影像變化不一致': 'Near-zero speed conflicts with visible road movement',
    '需要至少四個具有公尺座標的道路校正點': 'At least four metric road reference points required',
    '校正點包含非有限數值': 'Calibration coordinates must be finite',
    '無法建立道路平面轉換': 'Could not establish the road-plane transform',
    '道路校正點不一致': 'Road calibration points are inconsistent',
    '道路平面誤差過大，請重新校正': 'Road-plane error is too high. Recalibrate the road.',
    '停止線必須有兩個端點': 'The stop line requires two endpoints',
    '停止線未落在可信道路平面': 'Stop line lies outside the reliable road plane',
    '車輛框必須含 x、y、w、h': 'Vehicle bounding box requires x, y, w and h',
    '車輛框大小無效': 'Invalid vehicle bounding-box size',
    '車輪接觸點不在可信道路平面': 'Wheel contact point lies outside the reliable road plane',
    '未標記已知尺度線': 'No reference line marked',
    '尺度線未落在可信道路平面': 'Reference line lies outside the reliable road plane',
    '尺度線投影長度無效': 'Invalid projected reference-line length',
    '需要影片 path': 'A video path is required',
    '不是可讀取的影片檔': 'The selected video file could not be read',
    '找不到共享影片': 'Shared video not found',
    '需要 calibration 物件': 'A calibration object is required',
    '需要 frame、calibration、timestamp_s': 'frame, calibration and timestamp_s are required',
    'calibration、timestamp_s、road_polygon 或 dynamic_boxes 格式錯誤': 'Invalid calibration, timestamp_s, road_polygon or dynamic_boxes format',
  };
  // Variable values come from the renderer or the API. Keep them intact while
  // translating the surrounding text, including saved event entries.
  const patterns = [
    [/^號誌 (.+)$/, 'Signal $1'], [/^尺度 (.+)$/, 'Scale $1'],
    [/^停止線距離 (.+)$/, 'Distance to stop line: $1'],
    [/^已標示 (.+) 點。$/, 'Marked $1 points.'],
    [/^已記錄第 (\d+) 個地面對應點（至少需要 4 個）。$/, 'Ground reference point $1 recorded. At least four are required.'],
    [/^高度 (.+)$/, 'Height $1'], [/^地面點 (.+)$/, 'Ground points $1'],
    [/^已採用 (.+) 的車道建議；請檢查後儲存。$/, 'Lane suggestion from $1 applied. Review it and save the calibration.'],
    [/^累積中 (.+) 秒$/, 'Collecting frames for $1 s'], [/^追蹤 (.+) 點$/, 'Tracking $1 points'],
    [/^比對基線 (.+) 秒$/, 'Match baseline $1 s'], [/^LK (.+) 步$/, 'LK $1 steps'], [/^(\d[\d.]*) 秒$/, '$1 s'],
    [/^候選 (.*)$/, 'Candidates $1'], [/^道路 (.*)$/, 'Road $1'],
    [/^極敏感投影排除 (.+) 點$/, 'Rejected $1 unstable projections'],
    [/^分區共識 (.+)$/, 'Regional consensus $1'], [/^單幀 (.+)$/, 'Raw $1'],
    [/^共識 (.+)$/, 'Consensus $1'], [/^尺度 ×(.+)$/, 'Scale ×$1'],
    [/^(\d+) 塊$/, '$1 patches'], [/^(\d+) 點$/, '$1 points'],
    [/^車道偏移，請修正方向(?:（偏移 (.+)）)?$/, 'Lane departure. Correct your course.', ' (offset $1)'],
    [/^車道內（偏移 (.+)）$/, 'In lane (offset $1)'],
    [/^校正點格式錯誤：(.+)$/, 'Invalid road calibration point: $1'],
  ];
  const errors = {
    '模型暖機失敗': 'Model warm-up failed', '模型不可用': 'Model unavailable',
    '辨識失敗': 'Detection failed', '無法載入影片': 'Unable to load video', '無法選擇影片': 'Unable to select video',
  };
  const bindings = new WeakMap();
  let current = localStorage.getItem(storageKey) === 'en' ? 'en' : 'zh-Hant';
  let onChange = () => {};

  function translate(text) {
    if (current !== 'en' || !text) return text;
    if (Object.hasOwn(english, text)) return english[text];
    if (text.includes(' · ')) return text.split(' · ').map(translate).join(' · ');
    const separator = text.indexOf('：');
    if (separator > 0 && Object.hasOwn(errors, text.slice(0, separator))) {
      return errors[text.slice(0, separator)] + ': ' + translate(text.slice(separator + 1));
    }
    for (const [pattern, replacement, suffix] of patterns) {
      const match = text.match(pattern);
      if (match) return text.replace(pattern, replacement + (suffix && match[1] ? suffix : ''));
    }
    return text;
  }

  function paint(node, { source, prefix, attribute }) {
    const value = prefix + translate(source);
    if (attribute) {
      node.setAttribute(attribute, value);
    } else if (node.textContent !== value) {
      node.textContent = value;
    }
  }

  function setText(node, source, prefix = '') {
    const binding = { source: String(source), prefix };
    if (!bindings.has(node)) node.setAttribute('data-i18n-bound', '');
    bindings.set(node, binding);
    paint(node, binding);
  }

  function apply(language) {
    current = language === 'en' ? 'en' : 'zh-Hant';
    document.documentElement.lang = current;
    document.getElementById('interfaceLanguage').value = current;
    for (const node of document.querySelectorAll('[data-i18n-bound]')) paint(node, bindings.get(node));
    onChange();
  }

  function init(callback = onChange) {
    onChange = callback;
    for (const node of document.querySelectorAll('[data-i18n]')) setText(node, node.textContent.trim());
    for (const node of document.querySelectorAll('[data-i18n-attribute]')) {
      const attribute = node.dataset.i18nAttribute;
      node.setAttribute('data-i18n-bound', '');
      bindings.set(node, { attribute, source: node.getAttribute(attribute), prefix: '' });
    }
    apply(current);
    document.getElementById('interfaceLanguage').addEventListener('change', event => {
      localStorage.setItem(storageKey, event.target.value);
      apply(event.target.value);
    });
    window.addEventListener('storage', event => {
      if (event.key === storageKey) apply(event.newValue);
    });
  }

  return { init, setText, translate, get current() { return current; } };
})();
