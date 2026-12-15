# RoadGuard 專案交接筆記

## 目標與現況

此專案是本機執行的行車紀錄器即時風險模擬器。目前功能包括：

- 使用 YOLO11s 找出全畫面中的交通號誌，並在偵測框中以色彩判斷紅／綠燈。
- 紅燈加上影像運動代理指標時，顯示減速或闖紅燈警示。
- 車道偏離偵測：優先用 YOLOP ONNX；缺少模型時使用 Canny/Hough 幾何備援。
- 瀏覽器前端只保留最新影格；模型忙碌時不建立舊影格佇列。

主要檔案：

- `index.html`、`styles.css`、`app.js`：瀏覽器 UI 與影格傳送。
- `server.py`：Flask 靜態站點、`/detect` 與 `/lane-detect` API。
- `prepare_traffic_model.py`：建立 YOLO11s TensorRT FP16 engine。
- `lane_detector.py`：YOLOP/Canny-Hough 車道偵測。
- `geometry.py`：以四個以上影像↔道路公尺對應點建立 homography，量測前車與停止線距離。
- `vision_speed.py`：使用影片時間戳、道路 ROI LK 光流與有效 homography 估自車速度。
- `environment.yml`：Conda CUDA 環境。
- `desktop/`：Electron 桌面外殼；由 `desktop/main.js` 啟動 Flask、輪詢 `/health`，再載入本機 UI。

## 執行環境（已驗證）

- GPU：NVIDIA GeForce RTX 4060 Laptop GPU，8 GB VRAM。
- NVIDIA 驅動：560.94；`nvidia-smi` 顯示 CUDA 12.6。
- 專案 Conda 環境名稱為 `roadguard`。從專案根目錄啟用環境，再使用該環境的 Python。

```powershell
conda activate roadguard
python -c "import sys; print(sys.executable)"
```

若背景執行器啟動 Conda 時遇到 Windows DLL 錯誤，可直接用上一步輸出的 Python 執行檔啟動驗證指令。

## PyTorch 相依注意事項

`roadguard` 曾同時存在 Pip CPU 版 `torch` 與 Conda CUDA 版 PyTorch，導致 `torch.cuda.is_available()` 為 `False`。已修正並驗證：

```text
torch 2.5.1
torch.cuda.is_available() == True
GPU == NVIDIA GeForce RTX 4060 Laptop GPU
```

避免在此環境用 Pip 安裝或升級 `torch`、`torchvision`。請優先使用 Conda 的 `pytorch`、`torchvision`、`pytorch-cuda=12.4` 套件。若 CUDA 再度失效，先檢查：

```powershell
python -c "import torch; print(torch.__version__, torch.cuda.is_available())"
```

## 已驗證結果

- `lane_detector.py` 已修正 HoughLinesP 的形狀相容性。OpenCV 可能回傳 `(N,1,4)` 或 `(N,4)`；必須透過 `_segments()` 的 `reshape(-1,4)` 正規化後再解包線段。
- 對 `dashvideo.mp4` 抽樣 10 張影格執行車道偵測：無例外；結果為 6 張 `safe`、3 張 `departure`、1 張 `unknown`，目前使用 `opencv-fallback`。
- Flask `POST /lane-detect` 以實際影片 JPEG 回傳 HTTP 200。
- Flask `POST /detect` 以實際影片 JPEG 回傳 HTTP 200，且偵測到 1 個 COCO class 9（traffic light）。
- YOLO11s、`imgsz=960`、CUDA FP16 在暖機後推論約 14.8–15.5 ms/影格；首次推論約 3 秒為模型暖機。

## 模型與效能設定

- 號誌模型權重：專案根目錄的 `yolo11s.pt`。
- `server.py` 優先載入 `models/traffic_yolo11s_960_fp16.engine`；不存在時改用 CUDA PyTorch `yolo11s.pt`。
- 號誌端點設定：`imgsz=960`、COCO class `9`、`conf=0.20`、GPU `device=0`。
- 小號誌策略：`detect_small_traffic_lights()` 先跑全畫面；無候選或候選小於 28 px 時，追加四個 60% 寬高的重疊切片並 NMS 去重。實測一張漏檢影格即使降至 conf=0.05 仍無候選；下一步是蒐集標註資料微調專用號誌模型。
- 低延遲場景路徑：`/detect` 以一次 YOLO 呼叫取得 class 9 號誌和 class 2/3/5/7 車輛，再僅對小／漏檢號誌切片。前端只使用與目前影片時間相差 ≤350 ms 的結果，舊結果必須丟棄，禁止疊到新畫面。
- 前端號誌與車道請求間隔皆為 120 ms；兩者可平行送出，但各自模型忙碌時不建立佇列，只保留最新影格。車道頻率已從 250 ms 恢復，因延遲根因為影格傳遞而非車道推論。
- 目前 UI 顯示的 `half=True` 會產生 Ultralytics 的 deprecation warning，但推論可正常運作。

## TensorRT 與 YOLOP 待辦

- GitHub 版本不含 TensorRT engine。可在已設定 TensorRT 的目標電腦執行 `python prepare_traffic_model.py` 建立。
- 建置曾因缺少 `onnx`、`onnxruntime-gpu`、`onnxslim` 而停住；不要假設 `models/traffic_yolo11s_960_fp16.engine` 已存在。建立前先檢查依賴是否可 import。
- `models/yolop-640-640.onnx` 已下載供日後實驗，但預設不載入；目前 OpenCV 的 YOLOP 走 CPU（約 240 ms，`cv2.cuda.getCudaEnabledDeviceCount()==0`），沒有改善速度估測且可能造成端點排隊。車道與速度預設恢復 Canny/Hough 與校正道路範圍；只有明確設定 `ROADGUARD_YOLOP_ONNX` 時才啟用 YOLOP。
- 一般 Pip/Conda OpenCV 通常沒有 CUDA DNN 支援；`lane_detector.py` 會安全退回 CPU 或 Canny/Hough，不應因缺少 YOLOP 模型而阻斷系統。

## 道路幾何、距離與速度

- 校正 UI (`index.html`/`app.js`) 會儲存 `camera_height_m`、`known_scale_line`、`manual_lane` 與 `ground_correspondences`。兩個模式透過 `/detect` 的選用 `road_calibration` 欄位自動取得停止線距離，沿用既有道路公尺校正。
- 公尺量測嚴格要求至少 4 個 `image ↔ ground` 對應點；`ground` 使用 `[橫向 X m, 前向 Y m]`。不要以單一已知線段或相機高度直接輸出 km/h／距離。
- `/geometry/measure`：輸入校正、停止線與車輛框，回傳距離、橫向偏移與可信度。
- `/vehicle-detect`：回傳 car/motorcycle/bus/truck 框，需再交給 `/geometry/measure` 得到公尺距離。
- 兩種模式呼叫 `/geometry/measure` 時傳入畫面下方中央的 `ego_path_origin`。以其地面投影的橫向位置為中心，沿校正前向軸取左右各 1.3 公尺範圍內最近的前車。回傳 `in_ego_path` 與 `ego_vehicle`。既有 `ego_lane_polygon` 呼叫仍保留車道中央 70% 的行為。
- `/speed-estimate`：multipart `frame`、`calibration`、`timestamp_s`；只在有效校正、合理時間差和足夠道路光流特徵下輸出 `speed_kmh`，否則應尊重 `reason` 而非顯示假精確數值。
- 速度架構使用完整影片的原始畫面（非疊圖 canvas），前端以約 10 FPS 取樣，並提供 `session_id` 讓不同視窗／影片不會共用光流歷史。速度估測要求至少 6 個地面對應點；`vision_speed.py` 優先使用手動車道四邊形、其次使用地面對應點凸包做道路遮罩，排除建築／樹木等非道路平面特徵。舊版 `8 m/s` 內部篩選會錯誤拒絕約 28.8 km/h 以上速度，已提升為 55.6 m/s 的物理合理上限，最終輸出仍限制在 180 km/h。
- 速度端會額外傳入最新 `lane_polygon`，`vision_speed.py` 將其以中心左右擴張 2.6 倍，建立自車道加相鄰車道的動態道路走廊；該走廊隨每次 Canny/Hough 車道結果更新，不是固定校正影格的框。最多尋找 500 點；最少 8 個初始角點、5 個可信追蹤／離群值內點才輸出，較少點會降低 `confidence`。
- `/speed-estimate` 也接受最新 `dynamic_boxes`，前端重用 `/detect` 已取得的車、人、機車框（不增加 YOLO 推論），把它們與周邊 12 px 從動態道路走廊扣除，避免相鄰車道車輛污染光流。

- 速度候選合併 Shi–Tomasi 和 ORB 特徵，優先取道路遮罩中較近的紋理。雙向 LK 後，使用地面投影與位移共識篩選。影像 RANSAC 僅列為診斷；Debug mode 綠色是採用點、橘色是排除點。俯視路面紋理比對保留為估速備援。

- 速度不得以絕對 ground Y 例如 2–20m 或 1.5–35m 篩選，因為地面座標原點平移應不影響前後位置差與 km/h；近距優先必須以道路 ROI 的相對影像 Y 實作。回歸測試涵蓋 ground Y 整體 +100/+250m 時 raw speed 不變，以及 0.1 秒內 1/2/4/6 像素已知位移的線性 km/h 比例。
- API 同時回傳 raw_speed_kmh 與平滑 speed_kmh；前端主數字顯示 EMA 平滑值，診斷列必須顯示原始速度，以分辨校正倍率問題和短暫平滑延遲。

- 速度穩定性：LK 必須做 forward-backward round-trip 檢查（目前 <=1.2 px）；單次 raw speed 不可直接主導 UI，維護最近 0.8 秒影片時間的 raw speed 中位數 consensus，再做 EMA。API 回傳 raw_speed_kmh、consensus_speed_kmh 與 speed_kmh；前端分別標為單幀、共識與主數字。這是為了抑制畫面上偶發錯配/鏡頭姿態變動造成的 70 km/h 尖峰，不是比例尺度修正。

- 前端速度請求最少間隔 90 ms，且傳 incremental=true。每個短步做雙向 LK，保留同一批點，累積至少 0.275 秒影片時間才用首尾位置估速。最小有效移動門檻套在完整基線。未傳 incremental 的 API 呼叫維持雙影格模式。號誌與車道 API 各自取樣。

## 驗證建議

在任何模型或 API 修改後，至少執行：

```powershell
conda activate roadguard
python -m py_compile server.py lane_detector.py prepare_traffic_model.py
node --check app.js
```

再使用 `server.app.test_client()` 以本機行車紀錄器影片的 JPEG 影格測試 `/detect` 與 `/lane-detect`。手邊有 `dashvideo.mp4` 時可以用原本的測試片段。實際影格可以驗證 OpenCV 回傳形狀與 CUDA 執行環境。

Electron 預設使用啟動終端機 PATH 裡的 `python`，可用 `ROADGUARD_PYTHON` 指定執行檔。驗證外殼修改時執行 `node --check desktop/main.js` 與 `node --check desktop/preload.js`。安裝 Electron 後，以 `npm --prefix desktop start` 進行人工啟動測試。

## 2026-12-07 號誌偵測強化

- TensorRT engine 的第一個推論會建立 execution context，實測可花 3–4.5 秒；前端 350 ms 時效機制會正確丟棄該過期結果。`POST /warmup` 會以黑色 960×960 frame 顯式載入並暖機；`GET /health` 回傳 `ready`、`loaded`、`warming` 與 `warmup_ms`，但不會自行觸發暖機。
- `app.js` 的 `ready()` 會先呼叫 `/warmup` 並鎖定播放鍵；完成後才允許播放。不可移除此流程，否則首次 `/detect` 很容易被視為過期。
- `/detect` 保持既有欄位，另回傳 `frame_width`、`frame_height`、`warmed`；每個號誌框帶有 `source` (`full` 或 `tile`)。
- 小號誌切圖觸發不得只看最大邊長。現行規則會在短邊 <24 px、面積 <900 px²、信心 <0.30 或候選太少時切圖；如此可處理約 36×18 px 的水平號誌。切圖仍覆蓋畫面，不可假設固定號誌位置。
- 前端不可用全畫面最高信心號誌直接判色。`selectEgoTraffic()` 以手動車道校正優先、畫面中央走廊備援，選出本車方向號誌；`signalColor()` 只分析它。單一漏檢最多追蹤保留 0.22 秒，且不得以過期 API 回應更新追蹤。
- `evaluate_traffic.py` 是離線回歸工具，會重用 `server.detect_scene()`、先暖機、輸出 JSON/CSV；可用包含 `bbox: [x, y, width, height]` 的人工標註 JSON 計算 IoU 0.30 下的 TP/FP/FN、precision、recall。
- 實測 `dashvideo_frames/frame_000030000ms.png`：暖機後中央前方紅燈可由 tile 偵測，約 36×18 px、信心約 0.64，`/detect` 約 121 ms；`frame_000050000ms.png` 的數像素遠距紅燈仍漏檢，必須以台灣行車紀錄器專用標註資料微調模型改善。
