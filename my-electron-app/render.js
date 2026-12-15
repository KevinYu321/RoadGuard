
// ==========================================
// 1. 後端連線設定
// ==========================================

const BACKEND_IP = "127.0.0.1:8000";

const VIDEO_SRC = `http://${BACKEND_IP}/api/video_feed`;
const WS_URL = `ws://${BACKEND_IP}/ws/alerts`;


// ==========================================
// 2. 取得 HTML 元素
// ==========================================

const video = document.getElementById("video");
const canvas = document.getElementById("overlay");
const placeholder = document.getElementById("placeholder");
const statusEl = document.getElementById("status");
const banner = document.getElementById("alertBanner");
const alertList = document.getElementById("alertList");
const alertIcon = document.getElementById("alertIcon");
const alertText = document.getElementById("alertText");


// ==========================================
// 3. 警告類型設定
// ==========================================

const ALERT_TYPES = {
    red_light: {
        level: "danger",
        text: "前方紅燈",
        icon: "icons/red-light.svg"
    },

    intersection: {
        level: "warn",
        text: "接近路口",
        icon: "icons/intersection.svg"
    },

    speeding: {
        level: "danger",
        text: "車速過快",
        icon: "icons/speeding.svg"
    },

    double_yellow_line: {
        level: "warn",
        text: "注意雙黃線",
        icon: "icons/intersection.svg"
    }
};

const PRIORITY = {
    danger: 2,
    warn: 1,
    info: 0
};


// ==========================================
// 4. 系統狀態
// ==========================================

const activeAlerts = new Map();

let socket;
let videoReady = false;
let alertReady = false;
let currentAlertKey = null;

let videoRetry;
let socketRetry;
let stopped = false;


// ==========================================
// 5. Canvas 尺寸設定
// ==========================================

function resizeCanvas() {
    canvas.width = canvas.clientWidth;
    canvas.height = canvas.clientHeight;
}

window.addEventListener("resize", resizeCanvas);
resizeCanvas();


// ==========================================
// 6. MJPEG 即時影像接收
// ==========================================

function connectVideo() {

    if (stopped) return;

    clearTimeout(videoRetry);

    videoReady = false;

    placeholder.style.display = "flex";
    placeholder.textContent = "等待即時影像";

    updateAlertDisplay();

    video.onload = () => {

        videoReady = true;

        placeholder.style.display = "none";

        updateAlertDisplay();
    };

    video.onerror = () => {

        videoReady = false;

        placeholder.style.display = "flex";
        placeholder.textContent = "影像連線失敗，重新連線中";

        updateAlertDisplay();

        clearTimeout(videoRetry);

        videoRetry = setTimeout(connectVideo, 3000);
    };

    // 避免使用快取的影像
    video.src = VIDEO_SRC + "?t=" + Date.now();
}


// ==========================================
// 7. WebSocket 連線
// ==========================================

function connectWebSocket() {

    if (stopped) return;

    clearTimeout(socketRetry);

    alertReady = false;
    activeAlerts.clear();

    updateAlertDisplay();

    socket = new WebSocket(WS_URL);

    socket.onopen = () => {

        console.log("WebSocket 已連線");

        statusEl.textContent = "警告通道已連線，等待資料";
    };

    socket.onmessage = (event) => {

        try {

            const data = JSON.parse(event.data);

            console.log("收到後端資料：", data);

            handleAlert(data);

        } catch (error) {

            console.error("JSON 解析失敗：", error);
        }
    };

    socket.onclose = () => {

        console.log("WebSocket 已斷線");

        alertReady = false;

        activeAlerts.clear();

        updateAlertDisplay();

        // 3 秒後重新連線
        if (!stopped) {
            socketRetry = setTimeout(connectWebSocket, 3000);
        }
    };

    socket.onerror = (error) => {

        console.error("WebSocket 連線錯誤：", error);

        socket.close();
    };
}


// ==========================================
// 8. 驗證後端傳來的資料
// ==========================================

function validEvent(data) {

    return data &&
        (
            typeof data.event_id === "string" ||
            Number.isInteger(data.event_id)
        ) &&
        Object.hasOwn(ALERT_TYPES, data.type) &&
        Object.hasOwn(PRIORITY, data.level) &&
        typeof data.active === "boolean";
}


// ==========================================
// 9. 處理後端警告事件
// ==========================================

function handleAlert(data) {

    // 完整警告狀態
    if (data?.kind === "snapshot") {

        if (!Array.isArray(data.events) ||
            !data.events.every(validEvent)) {
            return;
        }

        activeAlerts.clear();

        for (const event of data.events) {

            if (event.active) {

                activeAlerts.set(event.event_id, event);
            }
        }

        alertReady = true;
    }

    // 心跳訊息（目前僅接收）
    else if (data?.kind === "heartbeat") {

        return;
    }

    // 一般警告事件
    else {

        if (!validEvent(data)) {

            console.warn("無效的警告資料：", data);

            return;
        }

        if (data.active === true) {

            // 避免重複新增警告紀錄
            if (!activeAlerts.has(data.event_id)) {

                logAlert(data);
            }

            activeAlerts.set(data.event_id, data);

        } else {

            // 解除指定的警告
            activeAlerts.delete(data.event_id);
        }
    }

    updateAlertDisplay();
}


// ==========================================
// 10. 更新警告顯示
// ==========================================

function updateAlertDisplay() {

    statusEl.textContent =
        "影像：" + (videoReady ? "已接收" : "等待連線") +
        " ｜ 偵測：" + (alertReady ? "已接收資料" : "等待資料");

    // 尚未取得完整的警告資料
    if (!alertReady && activeAlerts.size === 0) {

        currentAlertKey = null;

        banner.className = "banner warn";

        setIcon(null);

        alertText.textContent = "等待偵測資料／連線中斷";

        return;
    }

    const alerts = [...activeAlerts.values()];

    // 危險程度由高到低排序
    alerts.sort((a, b) =>
        PRIORITY[b.level] - PRIORITY[a.level]
    );

    const alert = alerts[0];

    if (alert) {

        const key = JSON.stringify([
            alert.event_id,
            alert.type,
            alert.level
        ]);

        if (currentAlertKey !== key) {

            currentAlertKey = key;

            showAlert(alert.type, alert.level);
        }

    } else {

        currentAlertKey = null;

        if (videoReady) {

            clearAlert();

        } else {

            banner.className = "banner warn";

            setIcon(null);

            alertText.textContent = "影像尚未連線";
        }
    }
}


// ==========================================
// 11. 設定警告圖示
// ==========================================

function setIcon(src) {

    alertIcon.hidden = !src;

    if (src) {

        alertIcon.src = src;

    } else {

        alertIcon.removeAttribute("src");
    }
}


// ==========================================
// 12. 顯示警告
// ==========================================

function showAlert(type, level = ALERT_TYPES[type]?.level) {

    const alert = ALERT_TYPES[type];

    if (!alert) {

        console.warn("未知的警告類型：", type);

        return;
    }

    banner.className = `banner ${level}`;

    setIcon(alert.icon);

    alertText.textContent = alert.text;
}


// ==========================================
// 13. 新增歷史警告紀錄
// ==========================================

function logAlert(event) {

    const alert = ALERT_TYPES[event.type];

    const li = document.createElement("li");

    li.className = event.level;

    const time = new Date().toLocaleTimeString(
        "zh-TW",
        { hour12: false }
    );

    const img = document.createElement("img");

    img.src = alert.icon;
    img.alt = "";

    const span = document.createElement("span");

    span.textContent = `[${time}] ${alert.text}`;

    li.append(img, span);

    alertList.prepend(li);

    // 最多保留 50 筆警告紀錄
    while (alertList.children.length > 50) {

        alertList.lastChild.remove();
    }
}


// ==========================================
// 14. 解除警告
// ==========================================

function clearAlert() {

    banner.className = "banner safe";

    setIcon("icons/safe.svg");

    alertText.textContent = "目前無警告";
}


// ==========================================
// 15. 保留手動測試功能
// ==========================================

window.showAlert = showAlert;
window.clearAlert = clearAlert;


// ==========================================
// 16. 關閉視窗時停止連線
// ==========================================

window.addEventListener("beforeunload", () => {

    stopped = true;

    clearTimeout(videoRetry);
    clearTimeout(socketRetry);

    if (socket) {

        socket.close();
    }

    video.removeAttribute("src");
});


// ==========================================
// 17. 啟動系統
// ==========================================

const source = document.getElementById("source");
const player = document.getElementById("player");
function updateLocalVideo() {
    if (source.value !== "file") return;
    videoReady = !player.error && player.readyState >= 1;
    placeholder.style.display = player.error ? "flex" : "none";
    placeholder.textContent = "無法播放這部影片";
    updateAlertDisplay();
}
function selectSource() {
    const live = source.value === "live";
    video.hidden = !live;
    player.hidden = live;
    document.getElementById("picker").hidden = live;
    document.getElementById("uploadTools").hidden = live;
    if (live) {
        player.pause();
        connectVideo();
    } else {
        clearTimeout(videoRetry);
        video.onload = video.onerror = null;
        video.removeAttribute("src");
        updateLocalVideo();
    }
}
for (const event of ["loadedmetadata", "emptied", "error"]) {
    player.addEventListener(event, updateLocalVideo);
}
source.addEventListener("change", selectSource);
selectSource();
connectWebSocket();
