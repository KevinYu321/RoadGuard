/* RoadGuard UI. Detector requests are latest-frame only: no stale-frame queue. */
const $ = id => document.getElementById(id);
const { setText: setUiText, translate: tr } = RoadGuardLanguage;
const video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d', {willReadFrequently:true});
const work = $('workCanvas'), wctx = work.getContext('2d', {willReadFrequently:true});
const transfer = document.createElement('canvas'), tctx = transfer.getContext('2d');
const speedFrame = document.createElement('canvas'), speedCtx = speedFrame.getContext('2d', {willReadFrequently:true});
const laneFrame = document.createElement('canvas'), laneCtx = laneFrame.getContext('2d');
const newSpeedSession=()=>globalThis.crypto?.randomUUID?.()||`speed-${Date.now()}-${Math.random()}`;
const state = {stopLine:null,calibrationMode:null,calibrationClicks:[],
  traffic:[],selectedTraffic:null,trafficTrack:null,redHistory:[],motionHistory:[],fpsSamples:[],detectorBusy:false,detectorWarming:false,detectorAt:0,
  detectorSeq:0,inference:0,renderAt:0,overlayTimestamp:-Infinity,overlayVisibleUntil:0,lane:null,laneBusy:false,laneAt:0,laneSeq:0,vehicles:[],vehicleBusy:false,vehicleAt:0,geometry:null,speedTracks:[],speedBusy:false,speedAt:0,speedSession:newSpeedSession(),speedResetPending:true,lastWarn:'',lastWarnAt:0};
const videoSync = new BroadcastChannel('roadguard-video-sync-v1');
let applyingVideoSync=false,lastVideoSync=0,activeSource=null,videoUrl=null,loadingRevision=0,playWhenReady=false,renderFrame=null;
const calibration = {camera_height_m:null, known_length_m:null, known_scale_line:null, manual_lane:[], ground_correspondences:[]};
try { Object.assign(calibration, JSON.parse(localStorage.getItem('roadguard-calibration') || '{}')); } catch (_) {}
// Migrate the original prototype's localStorage keys without losing an existing calibration.
calibration.camera_height_m ??= calibration.cameraHeightM ?? null;
calibration.known_length_m ??= calibration.knownLengthM ?? null;
calibration.known_scale_line ??= calibration.scaleLine ?? null;
calibration.manual_lane ??= calibration.manualLane ?? [];
calibration.ground_correspondences ??= [];
const fmt=t=>!isFinite(t)?'00:00.0':`${String(Math.floor(t/60)).padStart(2,'0')}:${(t%60).toFixed(1).padStart(4,'0')}`;
const source=()=>video;
const hasSource=()=>Boolean(activeSource && video.readyState >= HTMLMediaElement.HAVE_METADATA);
// A response is accepted only while it is close to its captured video time.
// Once accepted, keep it visible briefly in wall-clock time. Using the video
// clock for both checks made a response accepted near the threshold disappear
// again on the very next animation frame.
// JPEG encoding plus a four-tile pass can take roughly 0.34 s on the current
// local path. Rejecting at 0.20 s discarded valid results before they could
// ever be shown. The response is still bounded, never queued, and displayed
// only briefly after acceptance.
const MAX_RESULT_VIDEO_AGE=.50;
const OVERLAY_HOLD_MS=300;
const overlayFresh=()=>performance.now()<=state.overlayVisibleUntil;

function draw(){
  const s=source(),sw=video.videoWidth,sh=video.videoHeight;
  if(!sw||video.readyState<HTMLMediaElement.HAVE_CURRENT_DATA)return; canvas.width=sw;canvas.height=sh;ctx.drawImage(s,0,0,sw,sh);
  ctx.lineWidth=Math.max(2,sw/500);ctx.font=`${Math.max(14,sw/70)}px system-ui`;
  if(overlayFresh())for(const b of state.traffic){ctx.strokeStyle='#3ba7ff';ctx.strokeRect(b.x,b.y,b.w,b.h);ctx.fillStyle='#3ba7ff';ctx.fillText(tr(`號誌 ${(b.confidence*100).toFixed(0)}%`),b.x,b.y-7)}
  if(overlayFresh()&&state.selectedTraffic){const b=state.selectedTraffic;ctx.save();ctx.strokeStyle=b.predicted?'#ffc857':'#ff5964';ctx.lineWidth=Math.max(3,sw/320);if(b.predicted)ctx.setLineDash([8,5]);ctx.strokeRect(b.x,b.y,b.w,b.h);ctx.setLineDash([]);ctx.fillStyle=ctx.strokeStyle;ctx.fillText(b.predicted?'tracked signal':'ego signal',b.x,b.y+b.h+Math.max(16,sw/90));ctx.restore()}
  if(overlayFresh())for(const v of state.vehicles){ctx.strokeStyle='#d58cff';ctx.strokeRect(v.x,v.y,v.w,v.h);ctx.fillStyle='#d58cff';ctx.fillText(v.label||'vehicle',v.x,v.y-7)}
  if (state.speedTracks.length) {
    ctx.save();
    for (const track of state.speedTracks) {
      const accepted = track.state === 'accepted';
      ctx.strokeStyle = accepted ? '#70f0a0' : '#ffb75f';
      ctx.fillStyle = ctx.strokeStyle;
      ctx.globalAlpha = accepted ? .9 : .45;
      ctx.lineWidth = accepted ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(...track.old);
      ctx.lineTo(...track.new);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(...track.new, accepted ? 3 : 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  if(calibration.known_scale_line){const l=calibration.known_scale_line;ctx.strokeStyle='#b58cff';ctx.beginPath();ctx.moveTo(l.x1,l.y1);ctx.lineTo(l.x2,l.y2);ctx.stroke();ctx.fillStyle='#b58cff';ctx.fillText(tr(`尺度 ${calibration.known_length_m||'?'} m`),l.x1,l.y1-7)}
  if(calibration.manual_lane?.length===4){ctx.strokeStyle='#5fe3d6';ctx.fillStyle='#5fe3d622';ctx.beginPath();calibration.manual_lane.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.closePath();ctx.fill();ctx.stroke()}
  for(const c of calibration.ground_correspondences){ctx.fillStyle='#ffb75f';ctx.beginPath();ctx.arc(c.image.x,c.image.y,Math.max(4,sw/300),0,Math.PI*2);ctx.fill();ctx.fillText(`(${c.ground.x}, ${c.ground.y})`,c.image.x+5,c.image.y-5)}
  if(state.calibrationClicks.length){ctx.fillStyle='#fff';for(const p of state.calibrationClicks){ctx.beginPath();ctx.arc(p.x,p.y,Math.max(4,sw/300),0,Math.PI*2);ctx.fill()}}
  if(state.lane?.lane_polygon?.length===4){ctx.strokeStyle=state.lane.status==='departure'?'#ff5964':'#4bd88b';ctx.fillStyle=state.lane.status==='departure'?'#ff596433':'#4bd88b24';ctx.beginPath();state.lane.lane_polygon.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();ctx.fill();ctx.stroke()}
  if(overlayFresh()&&state.stopLine?.valid){
    const [left,right]=state.stopLine.endpoints;
    ctx.strokeStyle='#ffc857';ctx.lineWidth=Math.max(3,sw/350);ctx.beginPath();
    ctx.moveTo(...left);ctx.lineTo(...right);ctx.stroke();ctx.fillStyle='#ffc857';
    ctx.fillText(tr('停止線'),left[0],left[1]-7);
  }
}
function point(e){const b=canvas.getBoundingClientRect();return{x:(e.clientX-b.left)*canvas.width/b.width,y:(e.clientY-b.top)*canvas.height/b.height}}
canvas.onmousedown=e=>{
  if(state.calibrationMode)addCalibrationPoint(point(e));
};
function finishCalibrationGesture(){
  state.calibrationMode=null;state.calibrationClicks=[];
  $('canvasWrap').classList.remove('calibrating');
}
function beginCalibration(kind){
  if(!hasSource())return alert(tr('請先選擇影片。'));
  if(kind==='scale'&&!(Number($('knownLength').value)>0))return alert(tr('請先輸入已知線段的實際長度（公尺）。'));
  if(kind==='ground'&&(!$('groundX').value.trim()||!$('groundY').value.trim()||!Number.isFinite(Number($('groundX').value))||!Number.isFinite(Number($('groundY').value))))return alert(tr('請先輸入此點的地面 X、Y 座標（公尺）。'));
  video.pause();finishCalibrationGesture();state.calibrationMode=kind;
  $('canvasWrap').classList.add('calibrating');
  setCalibrationStatus(kind==='scale'?'請依序點選已知道路線段的兩端。':kind==='lane'?'依序點選車道四點：左上、左下、右下、右上。':'請在影格中點選此已知地面座標的位置。');
  draw();
}
function addCalibrationPoint(p){
  state.calibrationClicks.push(p);const mode=state.calibrationMode;
  const needed=mode==='lane'?4:mode==='ground'?1:2;
  if(state.calibrationClicks.length<needed){setCalibrationStatus(`已標示 ${state.calibrationClicks.length}/${needed} 點。`);draw();return}
  if(mode==='scale'){const [a,b]=state.calibrationClicks;calibration.known_scale_line={x1:a.x,y1:a.y,x2:b.x,y2:b.y};calibration.known_length_m=Number($('knownLength').value)}
  if(mode==='lane')calibration.manual_lane=[...state.calibrationClicks];
  if(mode==='ground'){calibration.ground_correspondences.push({image:{x:p.x,y:p.y},ground:{x:Number($('groundX').value),y:Number($('groundY').value)}});}
  finishCalibrationGesture();setCalibrationStatus(mode==='ground'?`已記錄第 ${calibration.ground_correspondences.length} 個地面對應點（至少需要 4 個）。`:mode==='scale'?'已記錄道路尺度線段，請儲存校正。':'已記錄手動車道區域，請儲存校正。');draw();updateCalibrationSummary();
}
function setCalibrationStatus(text){setUiText($('calibrationStatus'), text);setUiText($('systemStatus'), text)}
function updateCalibrationSummary(){
  $('cameraHeight').value=calibration.camera_height_m??'';$('knownLength').value=calibration.known_length_m??'';
  const parts=[];if(calibration.camera_height_m)parts.push(`高度 ${calibration.camera_height_m} m`);if(calibration.known_scale_line)parts.push(`尺度 ${calibration.known_length_m} m`);if(calibration.manual_lane?.length===4)parts.push('手動畫道 ✓');parts.push(`地面點 ${calibration.ground_correspondences.length}/4`);
  setUiText($('calibrationSummary'), parts.length?parts.join(' · '):'尚未儲存校正。');
}
function saveCalibration(){
  const height=Number($('cameraHeight').value);if(!(height>0))return alert(tr('請輸入鏡頭離地高度（公尺）。'));
  if(calibration.ground_correspondences.length<4)return alert(tr('請至少新增 4 個影像↔地面公尺對應點，才能建立道路平面。'));
  calibration.camera_height_m=height;if(Number($('knownLength').value)>0)calibration.known_length_m=Number($('knownLength').value);
  localStorage.setItem('roadguard-calibration',JSON.stringify(calibration));setCalibrationStatus('校正已儲存於本機瀏覽器。');updateCalibrationSummary();
}
function clearCalibration(){
  if(!confirm(tr('要清除目前儲存的道路幾何校正嗎？')))return;
  Object.assign(calibration,{camera_height_m:null,known_length_m:null,known_scale_line:null,manual_lane:[],ground_correspondences:[]});state.stopLine=null;finishCalibrationGesture();localStorage.removeItem('roadguard-calibration');setCalibrationStatus('已清除校正。');updateCalibrationSummary();draw();
}
function useDetectedLane(){
  const lane=state.lane;if(!lane?.left?.length||!lane?.right?.length)return alert(tr('請先播放影片，等待車道模型取得左右車道線。'));
  calibration.manual_lane=[{x:lane.left[0][0],y:lane.left[0][1]},{x:lane.left[1][0],y:lane.left[1][1]},{x:lane.right[1][0],y:lane.right[1][1]},{x:lane.right[0][0],y:lane.right[0][1]}];
  setCalibrationStatus(`已採用 ${lane.backend||'模型'} 的車道建議；請檢查後儲存。`);updateCalibrationSummary();draw();
}

const TRACK_HOLD_SECONDS=0.22;
function lineXAt(a,b,y){const dy=b.y-a.y;return Math.abs(dy)<1?a.x:a.x+(b.x-a.x)*(y-a.y)/dy}
function laneCentreAt(y){
  const fallback={centre:canvas.width*.5,half:canvas.width*.34,calibrated:false};
  const p=calibration.manual_lane;if(!Array.isArray(p)||p.length!==4)return fallback;
  // Calibration order is top-left, bottom-left, bottom-right, top-right.
  const left=lineXAt(p[0],p[1],y),right=lineXAt(p[3],p[2],y);
  if(!Number.isFinite(left)||!Number.isFinite(right)||Math.abs(right-left)<4)return fallback;
  return {centre:(left+right)*.5,half:Math.max(32,Math.abs(right-left)*.72),calibrated:true};
}
function egoSignalScore(box){
  const cx=box.x+box.w*.5,cy=box.y+box.h*.5,lane=laneCentreAt(cy);
  const alignment=Math.max(0,1-Math.abs(cx-lane.centre)/lane.half);
  const forward=Math.max(0,1-Math.abs(cy-canvas.height*.46)/(canvas.height*.58));
  const size=Math.min(1,Math.sqrt(Math.max(1,box.w*box.h))/80);
  // Alignment takes precedence: a bright cross-traffic signal must not replace
  // a lower-confidence light in the current travel corridor.
  return alignment*.55+forward*.16+size*.09+Math.min(1,box.confidence||0)*.20;
}
function selectEgoTraffic(candidates){
  if(!candidates?.length)return null;
  return candidates.map(b=>({...b,egoScore:egoSignalScore(b),predicted:false})).sort((a,b)=>b.egoScore-a.egoScore)[0];
}
function updateEgoTraffic(candidates,capturedAt){
  const selected=selectEgoTraffic(candidates),previous=state.trafficTrack;
  if(selected){
    let vx=0,vy=0;
    if(previous){const dt=capturedAt-previous.observedAt;if(dt>0&&dt<1){vx=(selected.x-previous.box.x)/dt;vy=(selected.y-previous.box.y)/dt;}}
    state.trafficTrack={box:{x:selected.x,y:selected.y,w:selected.w,h:selected.h,confidence:selected.confidence},observedAt:capturedAt,vx,vy};
    return selected;
  }
  if(!previous)return null;
  const age=capturedAt-previous.observedAt;
  if(age<0||age>TRACK_HOLD_SECONDS)return null;
  return {...previous.box,x:previous.box.x+previous.vx*age,y:previous.box.y+previous.vy*age,predicted:true,egoScore:null};
}
async function warmupDetector(){
  if(state.detectorWarming)return;
  state.detectorWarming=true;
  $('playPause').disabled=true;
  setUiText($('systemStatus'), '正在暖機 TensorRT 號誌模型…');
  try{
    const res=await fetch('/warmup',{method:'POST'}),data=await res.json();
    if(!res.ok||!data.ready)throw Error(data.error||'模型暖機失敗');
    setUiText($('systemStatus'), '號誌模型已就緒');
  }catch(err){
    setUiText($('systemStatus'), `模型暖機失敗：${err.message}`);
  }finally{
    state.detectorWarming=false;
    if(hasSource()){
      $('playPause').disabled=false;
      if(playWhenReady) playVideo();
    }
  }
}
async function requestDetection(){
  if(!hasSource()||!canvas.width||state.detectorWarming)return;if(state.detectorBusy)return; const now=performance.now(); if(now-state.detectorAt<150)return; state.detectorAt=now;state.detectorBusy=true;const seq=++state.detectorSeq,capturedAt=time();
  // The engine itself consumes a 960px input. Encoding 1920px JPEGs first was
  // wasting CPU time and made a current result look stale before it returned.
  const width=960,height=Math.max(1,Math.round(canvas.height*width/canvas.width));
  transfer.width=width;transfer.height=height;tctx.drawImage(source(),0,0,width,height);
  transfer.toBlob(async blob=>{
    try{
      if(seq!==state.detectorSeq)return;
      const form=new FormData();form.append('frame',blob,'frame.jpg');
      if(calibration.ground_correspondences.length>=4){
        form.append('road_calibration',JSON.stringify({ground_correspondences:calibration.ground_correspondences,
          frame_width:video.videoWidth,frame_height:video.videoHeight}));
      }
      const res=await fetch('/detect',{method:'POST',body:form}),data=await res.json();
      if(seq!==state.detectorSeq)return;
      if(!res.ok)throw Error(data.error||'偵測失敗');
      if(Math.abs(time()-capturedAt)>MAX_RESULT_VIDEO_AGE)return;
      const sx=canvas.width/(data.frame_width||width),sy=canvas.height/(data.frame_height||height);
      const scale=items=>(items||[]).map(item=>({...item,x:item.x*sx,y:item.y*sy,w:item.w*sx,h:item.h*sy}));
      state.traffic=scale(data.detections);state.vehicles=scale(data.vehicles);
      const stop=data.stop_line;
      state.stopLine=stop?.valid?{...stop,endpoints:stop.endpoints.map(([x,y])=>[x*sx,y*sy])}:stop;
      state.selectedTraffic=updateEgoTraffic(state.traffic,capturedAt);
      state.overlayTimestamp=capturedAt;state.overlayVisibleUntil=performance.now()+OVERLAY_HOLD_MS;
      state.inference=data.inference_ms||0;
      await requestGeometry(state.vehicles);
    }catch(err){
      if(seq!==state.detectorSeq)return;
      setUiText($('systemStatus'), `模型不可用：${err.message}`);
      state.traffic=[];state.selectedTraffic=null;state.vehicles=[];state.stopLine=null;
    }finally{state.detectorBusy=false;}
  },'image/jpeg',.76);
}
async function requestLane(){
  if(!hasSource()||!canvas.width||state.laneBusy)return;const now=performance.now();if(now-state.laneAt<120)return;state.laneAt=now;state.laneBusy=true;const seq=++state.laneSeq;
  laneFrame.width=canvas.width;laneFrame.height=canvas.height;laneCtx.drawImage(source(),0,0,laneFrame.width,laneFrame.height);
  laneFrame.toBlob(async blob=>{try{const form=new FormData();form.append('frame',blob,'frame.jpg');form.append('calibration',JSON.stringify(calibration));const res=await fetch('/lane-detect',{method:'POST',body:form});const data=await res.json();if(!res.ok)throw Error(data.error||'車道偵測失敗');if(seq===state.laneSeq){state.lane=data;updateLaneMetrics(data);if(data.status==='departure')laneAlert()}}catch(err){setUiText($('laneState'), '模型不可用');$('laneState').className='unknown'}finally{state.laneBusy=false}},'image/jpeg',.70);
}
async function requestVehicles(){
  if(!hasSource()||!canvas.width||state.vehicleBusy)return;const now=performance.now();if(now-state.vehicleAt<500)return;state.vehicleAt=now;state.vehicleBusy=true;
  canvas.toBlob(async blob=>{try{const form=new FormData();form.append('frame',blob,'frame.jpg');const res=await fetch('/vehicle-detect',{method:'POST',body:form});const data=await res.json();if(!res.ok)throw Error(data.error||'車輛偵測失敗');state.vehicles=data.vehicles||[];await requestGeometry(state.vehicles)}catch(err){state.vehicles=[];clearRangeMetrics()}finally{state.vehicleBusy=false}},'image/jpeg',.72);
}
async function requestGeometry(vehicles){
  try {
    const res = await fetch('/geometry/measure', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        calibration, vehicles,
        ego_path_origin: [canvas.width / 2, canvas.height * .96],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || '幾何量測失敗');
    state.geometry = data;
    updateRangeMetrics(data);
  } catch (_) { clearRangeMetrics(); }
}
function updateRangeMetrics(data){const c=data.calibration||{}, valid=c.valid;const first=data.ego_vehicle;if(!valid){setUiText($('frontDistance'), '校正不足');setUiText($('rangeConfidence'), c.reason||'—');return}setUiText($('frontDistance'), first?`${first.distance_m.toFixed(1)} m`:'行進方向未偵測到前車');setUiText($('rangeConfidence'), `${Math.round(c.confidence*100)}%`)}
function updateStopDistance(){
  const stop=state.stopLine;
  const value=stop?.valid&&overlayFresh()?`${stop.distance_m.toFixed(1)} m`:
    calibration.ground_correspondences.length<4?'需校正':stop?.reason||'未偵測到停止線';
  setUiText($('stopDistance'), value);
}
function clearRangeMetrics(){setUiText($('frontDistance'), '—');setUiText($('stopDistance'), '—');setUiText($('rangeConfidence'), '—')}
let speedSeekRevision = 0;
video.addEventListener('seeking', () => {
  state.detectorSeq++;
  state.stopLine=null;
  updateStopDistance();
  speedSeekRevision++;
  state.speedResetPending = true;
  state.speedTracks = [];
  setUiText($('selfSpeed'), '—');
  setUiText($('speedConfidence'), '等待新影格');
});

async function requestSpeed(){
  if (video.readyState < 2 || video.seeking || video.paused
      || state.speedBusy || calibration.ground_correspondences.length < 6) return;
  const now = performance.now();
  if (now - state.speedAt < 90) return;
  state.speedAt = now;
  state.speedBusy = true;
  // Feed the speed estimator video pixels without the overlay. The visible canvas contains
  // detection boxes, calibration labels and lane overlays, which otherwise
  // create artificial corners that move independently of the road.
  const capturedAt=time(),width=Math.min(960,video.videoWidth||960),height=Math.max(1,Math.round((video.videoHeight||540)*width/(video.videoWidth||960))),sx=width/(video.videoWidth||width),sy=height/(video.videoHeight||height);
  const speedCalibration={...calibration,ground_correspondences:calibration.ground_correspondences.map(row=>({...row,image:{x:row.image.x*sx,y:row.image.y*sy}})),manual_lane:(calibration.manual_lane||[]).map(p=>({x:p.x*sx,y:p.y*sy}))};
  if(calibration.known_scale_line){const line=calibration.known_scale_line;speedCalibration.known_scale_line={x1:line.x1*sx,y1:line.y1*sy,x2:line.x2*sx,y2:line.y2*sy}}
  const speedRoadPolygon=(state.lane?.lane_polygon||[]).map(([x,y])=>[x*sx,y*sy]);
  const speedDynamicBoxes=(state.vehicles||[]).map(box=>({...box,x:box.x*sx,y:box.y*sy,w:box.w*sx,h:box.h*sy}));
  speedFrame.width=width;speedFrame.height=height;speedCtx.drawImage(video,0,0,width,height);
  const reset = state.speedResetPending;
  const session = state.speedSession;
  const revision = speedSeekRevision;
  state.speedResetPending = false;
  speedFrame.toBlob(async blob => {
    try {
      if (!blob || session !== state.speedSession || revision !== speedSeekRevision) return;
      const form = new FormData();
      form.append('frame', blob, 'frame.jpg');
      form.append('calibration', JSON.stringify(speedCalibration));
      form.append('road_polygon', JSON.stringify(speedRoadPolygon));
      form.append('dynamic_boxes', JSON.stringify(speedDynamicBoxes));
      form.append('timestamp_s', String(capturedAt));
      form.append('session_id', session);
      form.append('incremental', 'true');
      if (reset) form.append('reset', 'true');
      const res = await fetch('/speed-estimate', {method:'POST', body:form});
      const data = await res.json();
      if (session !== state.speedSession || revision !== speedSeekRevision) return;
      if (!res.ok) throw Error(data.error || '速度估計失敗');
      const toCanvas = ([x, y]) => [x / sx, y / sy];
      state.speedTracks = (data.debug?.tracks || []).map(
        track => ({...track, old: toCanvas(track.old), new: toCanvas(track.new)})
      );
      updateSpeedMetrics(data);
    } catch (_) {
      if (session === state.speedSession && revision === speedSeekRevision) {
        setUiText($('selfSpeed'), '—');
        setUiText($('speedConfidence'), '—');
        state.speedTracks = [];
      }
    } finally {
      state.speedBusy = false;
    }
  }, 'image/jpeg', .90);
}
function updateLaneMetrics(lane){const departed=lane.status==='departure';setUiText($('laneState'), departed?'車道偏離':lane.status==='safe'?'車道內':'車道不明');$('laneState').className=departed?'red':lane.status==='safe'?'safe':'unknown';setUiText($('laneOffset'), lane.offset===null||lane.offset===undefined?'—':`${lane.offset>0?'+':''}${lane.offset} (${lane.backend})`)}
// The displayed km/h is deliberately smoothed for a less jumpy UI. Retain
// the unsmoothed sample in the diagnostic line so calibration scale errors
// can be distinguished from ordinary EMA response lag.
function updateSpeedMetrics(speed) {
  const d = speed.debug || {};
  if (speed.pending) {
    setUiText($('speedConfidence'), '累積中 ' + speed.dt_s.toFixed(2) + ' 秒 · 追蹤 ' + d.lk_tracked + '/' + d.candidates + ' 點');
    return;
  }
  const usesPatches = ['patches', 'corroborated_patches', 'large_patches'].includes(d.reference);
  const baselines = d.patch_baselines_s?.length ? d.patch_baselines_s : [speed.dt_s];
  const flowSteps = usesPatches ? '比對基線 ' + baselines.map(t => t.toFixed(2)).join(' / ') + ' 秒'
    : d.flow_steps ? 'LK ' + d.flow_steps + ' 步 · ' + speed.dt_s.toFixed(2) + ' 秒' : '';
  const stats = Number.isFinite(d.candidates)
    ? '候選 ' + d.candidates + ' · LK ' + d.lk_tracked + ' · 道路 ' + d.road_points + ' · RANSAC ' + d.ransac_inliers
    : '';
  const unstable = d.rejected_projection ? '極敏感投影排除 ' + d.rejected_projection + ' 點' : '';
  const regions = d.reference === 'road' && Number.isFinite(d.agreeing_regions)
    ? '分區共識 ' + d.agreeing_regions + '/' + d.region_count
    : '';
  if (!speed.valid) {
    setUiText($('selfSpeed'), '暫不輸出');
    setUiText($('speedConfidence'), [speed.reason || '—', flowSteps, stats, regions, unstable].filter(Boolean).join(' · '));
    return;
  }
  setUiText($('selfSpeed'), speed.speed_kmh.toFixed(1) + ' km/h');
  const raw = Number.isFinite(speed.raw_speed_kmh) ? '單幀 ' + speed.raw_speed_kmh.toFixed(1) : '';
  const consensus = Number.isFinite(speed.consensus_speed_kmh) ? '共識 ' + speed.consensus_speed_kmh.toFixed(1) : '';
  const scale = speed.scale_check?.valid ? '尺度 ×' + speed.scale_check.scale_ratio.toFixed(2) : '';
  const source = d.reference === 'large_patches' ? '大範圍路面比對' : usesPatches ? '俯視路面備援' : '';
  setUiText($('speedConfidence'), [
    Math.round(speed.confidence * 100) + '%',
    speed.features + (usesPatches ? ' 塊' : ' 點'), raw, consensus, scale,
    source, flowSteps, stats, regions, unstable,
  ].filter(Boolean).join(' · '));
}
function laneAlert(){const now=Date.now();if(state.lastWarn==='lane'&&now-state.lastWarnAt<6000)return;state.lastWarn='lane';state.lastWarnAt=now;const b=$('alertBanner');b.className='danger';setUiText(b, '車道偏離警示');event('車道偏離警示');beep()}
function signalColor(){
  if(!overlayFresh()||!state.selectedTraffic)return null;
  const b=state.selectedTraffic;work.width=Math.max(1,Math.round(b.w));work.height=Math.max(1,Math.round(b.h));wctx.drawImage(source(),b.x,b.y,b.w,b.h,0,0,work.width,work.height);
  const d=wctx.getImageData(0,0,work.width,work.height).data;let red=0,green=0,bright=0;
  for(let i=0;i<d.length;i+=4){const r=d[i],g=d[i+1],bl=d[i+2],max=Math.max(r,g,bl),min=Math.min(r,g,bl);if(max>125&&max-min>45){bright++;if(r>g*1.28&&r>bl*1.28)red++;if(g>r*1.15&&g>bl*1.1)green++}}
  return {red:bright?red/bright:0,green:bright?green/bright:0};
}
function motion(){const s=source(),y=Math.round(canvas.height*.58),h=Math.max(2,Math.round(canvas.height*.3));work.width=80;work.height=40;wctx.drawImage(s,canvas.width*.25,y,canvas.width*.5,h,0,0,80,40);const p=wctx.getImageData(0,0,80,40).data;let avg=0;for(let i=0;i<p.length;i+=4)avg+=(p[i]+p[i+1]+p[i+2])/3;avg/=1600;state.motionHistory.push(avg);if(state.motionHistory.length>8)state.motionHistory.shift();return state.motionHistory.length>1?Math.abs(avg-state.motionHistory[0])/35:0}
const RED_WARNING_THRESHOLD=.20;
function analyse(){const begun=performance.now();requestDetection();requestLane();const color=signalColor();if(!color)return metrics(null,performance.now()-begun);state.redHistory.push(color.red);if(state.redHistory.length>6)state.redHistory.shift();const red=state.redHistory.reduce((a,b)=>a+b,0)/state.redHistory.length,m=motion(),redLight=red>RED_WARNING_THRESHOLD&&red>color.green*1.15,risk=redLight?(m>.26?'danger':m>.09?'warning':'notice'):'safe';metrics({red,m,risk,redLight},performance.now()-begun)}
function metrics(r,ms){const now=performance.now();state.fpsSamples.push(now);state.fpsSamples=state.fpsSamples.filter(t=>now-t<1000);setUiText($('fps'), state.fpsSamples.length);setUiText($('latency'), `${Math.max(ms,state.inference).toFixed(1)} ms`);if(!r){setUiText($('lightState'), state.detectorBusy?'偵測中':'未偵測到');$('lightState').className='unknown';setUiText($('redConfidence'), '—');setUiText($('approach'), '—');setUiText($('riskState'), '待分析');setAlert('safe','');return}setUiText($('redConfidence'), `${Math.round(r.red*100)}%`);setUiText($('lightState'), r.redLight?'紅燈':'非紅燈');$('lightState').className=r.redLight?'red':'green';setUiText($('approach'), `${Math.min(100,Math.round(r.m*100))}%`);const text={safe:'安全',notice:'注意紅燈',warning:'請減速',danger:'即將闖紅燈'}[r.risk];setUiText($('riskState'), text);$('riskState').className=r.risk==='danger'?'red':r.risk==='warning'||r.risk==='notice'?'yellow':'safe';setAlert(r.risk,text)}
function setAlert(risk,text){const b=$('alertBanner');b.className='';if(risk==='warning'||risk==='danger'){b.classList.add(risk==='danger'?'danger':'warning');setUiText(b, text);const now=Date.now();if(state.lastWarn!==risk||now-state.lastWarnAt>6000){event(text);state.lastWarn=risk;state.lastWarnAt=now;if(risk==='danger')beep()}}}
function beep(){try{const a=new AudioContext(),o=a.createOscillator(),g=a.createGain();o.connect(g);g.connect(a.destination);o.frequency.value=880;g.gain.setValueAtTime(.08,a.currentTime);g.gain.exponentialRampToValueAtTime(.001,a.currentTime+.2);o.start();o.stop(a.currentTime+.2)}catch(_){}}
function event(t){const l=$('events');if(l.querySelector('.muted'))l.innerHTML='';const i=document.createElement('li');setUiText(i, t, `${fmt(time())}　`);l.prepend(i)}
function time(){return video.currentTime}
function timeline(){
  const t=time(),d=video.duration;
  setUiText($('timeLabel'), `${fmt(t)} / ${fmt(d)}`);
  $('seek').value=Number.isFinite(d)&&d>0?Math.round(t/d*1000):0;
}
// Rebuilding a 1920×1080 canvas on every display animation frame starved
// JPEG encoding callbacks. Twelve UI frames per second is ample for this
// safety simulator while leaving the main thread free for current inference.
const RENDER_INTERVAL_MS=1000/12;
function loop(){
  renderFrame=null;
  if(video.paused||video.ended)return;
  requestSpeed();
  const now=performance.now();
  if(now-state.renderAt>=RENDER_INTERVAL_MS){
    state.renderAt=now;draw();analyse();timeline();updateStopDistance();
  }
  renderFrame=requestAnimationFrame(loop);
}

function playVideo(){
  if(state.detectorWarming||!hasSource()){playWhenReady=true;return;}
  playWhenReady=false;
  video.playbackRate=1;
  video.play().catch(()=>{});
}

function resetVideoAnalysis(){
  state.detectorSeq++;state.laneSeq++;speedSeekRevision++;
  Object.assign(state,{
    traffic:[],selectedTraffic:null,trafficTrack:null,vehicles:[],lane:null,
    geometry:null,stopLine:null,redHistory:[],motionHistory:[],fpsSamples:[],inference:0,
    overlayTimestamp:-Infinity,overlayVisibleUntil:0,
    speedSession:newSpeedSession(),speedResetPending:true,speedTracks:[],
  });
  finishCalibrationGesture();
  setUiText($('laneState'), '尚未偵測');$('laneState').className='unknown';setUiText($('laneOffset'), '—');
  clearRangeMetrics();metrics(null,0);
  setUiText($('selfSpeed'), '等待影片播放');
  setUiText($('speedConfidence'), '需要至少 6 個道路校正點');
}

async function loadSelectedVideo(selection, at=0, autoplay=false){
  const revision=++loadingRevision;
  applyingVideoSync=true;
  playWhenReady=autoplay;
  video.pause();
  video.removeAttribute('src');
  video.load();
  if(videoUrl?.startsWith('blob:'))URL.revokeObjectURL(videoUrl);
  videoUrl=null;
  activeSource=selection;
  resetVideoAnalysis();
  setUiText($('playPause'), '播放');
  $('playPause').disabled=true;$('seek').disabled=true;
  setUiText($('systemStatus'), '正在載入影片');
  $('emptyState').hidden=false;setUiText($('emptyState'), '正在載入影片');
  ctx.clearRect(0,0,canvas.width,canvas.height);
  try {
    const url=await RoadGuardVideo.open(selection);
    if(revision!==loadingRevision){
      if(url.startsWith('blob:'))URL.revokeObjectURL(url);
      return;
    }
    videoUrl=url;
    video.onloadedmetadata=()=>{
      if(revision!==loadingRevision)return;
      if(Number.isFinite(at)&&at>0)video.currentTime=Math.min(at,video.duration||0);
      $('canvasWrap').style.aspectRatio=`${video.videoWidth} / ${video.videoHeight}`;
      setUiText($('sourceLabel'), '', selection.name);$('sourceLabel').title=selection.name;
      $('emptyState').hidden=true;$('seek').disabled=false;
      timeline();draw();warmupDetector();
      applyingVideoSync=false;
    };
    video.onerror=()=>{if(revision===loadingRevision)showVideoError('無法播放這個影片。');};
    video.src=url;
  }catch(err){if(revision===loadingRevision)showVideoError(err.message);}
}

function showVideoError(message){
  activeSource=null;applyingVideoSync=false;playWhenReady=false;
  $('playPause').disabled=true;$('seek').disabled=true;
  $('emptyState').hidden=false;setUiText($('emptyState'), message);
  setUiText($('systemStatus'), message);
  setUiText($('sourceLabel'), '未載入');$('sourceLabel').title='';
  ctx.clearRect(0,0,canvas.width,canvas.height);
}

function rememberPlayback(){
  if(hasSource())RoadGuardVideo.remember(activeSource,time(),!video.paused||playWhenReady);
}
function announceVideo(message){
  if(!applyingVideoSync&&activeSource)videoSync.postMessage({sender:'debug',token:activeSource.token,...message});
}
video.addEventListener('play',()=>{
  setUiText($('playPause'), '暫停');
  if(renderFrame===null)renderFrame=requestAnimationFrame(loop);
  if(!applyingVideoSync){rememberPlayback();announceVideo({type:'state',playing:true,time:time()});}
});
video.addEventListener('pause',()=>{
  setUiText($('playPause'), '播放');
  if(renderFrame!==null){cancelAnimationFrame(renderFrame);renderFrame=null;}
  if(!applyingVideoSync){rememberPlayback();announceVideo({type:'state',playing:false,time:time()});}
});
video.addEventListener('loadeddata',draw);
video.addEventListener('seeked',()=>{
  draw();timeline();
  if(!applyingVideoSync&&hasSource()){
    rememberPlayback();
    announceVideo({type:'time',playing:!video.paused,time:time()});
  }
});
video.addEventListener('timeupdate',()=>{
  timeline();
  if(!applyingVideoSync&&hasSource()){
    rememberPlayback();
    if(Date.now()-lastVideoSync>500){
      lastVideoSync=Date.now();announceVideo({type:'time',playing:!video.paused,time:time()});
    }
  }
});
videoSync.onmessage=({data})=>{
  if(!data||data.sender==='debug')return;
  if(data.type==='source'&&data.source){
    RoadGuardVideo.remember(data.source,data.time,data.playing);
    loadSelectedVideo(data.source,data.time,data.playing);
    return;
  }
  if(!hasSource()||(data.token&&data.token!==activeSource.token))return;
  applyingVideoSync=true;
  if(Number.isFinite(data.time)&&Math.abs(time()-data.time)>.18)video.currentTime=data.time;
  playWhenReady=Boolean(data.playing);
  if(data.playing){if(video.paused)playVideo();else playWhenReady=false;}
  else video.pause();
  applyingVideoSync=false;
  rememberPlayback();
};

$('chooseVideo').onclick=async()=>{
  $('chooseVideo').disabled=true;
  try{
    const selection=await RoadGuardVideo.pick($('videoInput'));
    if(!selection)return;
    RoadGuardVideo.remember(selection);
    const loading=loadSelectedVideo(selection);
    videoSync.postMessage({sender:'debug',type:'source',source:selection,time:0,playing:false});
    await loading;
  }catch(err){alert(tr(`無法載入影片：${err.message}`));}
  finally{$('chooseVideo').disabled=false;}
};
$('playPause').onclick=()=>{if(video.paused)playVideo();else{playWhenReady=false;video.pause();}};
$('userModeLink').addEventListener('click',rememberPlayback);
window.addEventListener('pagehide',rememberPlayback);
$('seek').oninput=e=>{
  if(Number.isFinite(video.duration))video.currentTime=video.duration*Number(e.target.value)/1000;
  timeline();
};
$('openCalibration').onclick=()=>{
  const panel=$('calibrationPanel'),toggle=$('openCalibration'),opening=panel.hidden;
  panel.hidden=!opening;
  toggle.setAttribute('aria-expanded',String(opening));
  setUiText(toggle, opening?'關閉校正精靈':'開啟校正精靈');
  if(opening)panel.scrollIntoView({block:'nearest'});
  else{finishCalibrationGesture();draw();}
};
$('calibrateScale').onclick=()=>beginCalibration('scale');
$('calibrateLane').onclick=()=>beginCalibration('lane');
$('useDetectedLane').onclick=useDetectedLane;
$('calibrateGround').onclick=()=>beginCalibration('ground');
$('saveCalibration').onclick=saveCalibration;
$('clearCalibration').onclick=clearCalibration;
RoadGuardLanguage.init(draw);
const priorVideo=RoadGuardVideo.saved();
if(priorVideo?.source)loadSelectedVideo(priorVideo.source,priorVideo.time,priorVideo.playing);
updateCalibrationSummary();
