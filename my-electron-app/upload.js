const fileInput = document.getElementById("file");
const uploadButton = document.getElementById("upload");
const uploadStatus = document.getElementById("uploadStatus");
const chunkSize = 4 * 1024 * 1024;
let selectedFile;
let previewUrl;
let uploadId = crypto.randomUUID();
let offset = 0;

fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    selectedFile = file;
    previewUrl = URL.createObjectURL(file);
    player.src = previewUrl;
    uploadId = crypto.randomUUID();
    offset = 0;
    uploadButton.disabled = false;
    uploadStatus.textContent = file.name;
});

uploadButton.addEventListener("click", async () => {
    fileInput.disabled = uploadButton.disabled = true;
    try {
        const total = selectedFile ? selectedFile.size : await window.bundledVideo.size();
        if (!total) throw new Error("影片檔是空的");
        while (offset < total) {
            const end = Math.min(offset + chunkSize, total);
            uploadStatus.textContent = `正在上傳第 ${Math.floor(offset / chunkSize) + 1}／${Math.ceil(total / chunkSize)} 塊`;
            const body = selectedFile ? selectedFile.slice(offset, end) : await window.bundledVideo.chunk(offset);
            const response = await fetch(`http://127.0.0.1:8001/uploads/${uploadId}?offset=${offset}&total=${total}`, {
                method: "PUT", body, signal: AbortSignal.timeout(60000)
            });
            if (!response.ok) throw new Error(`接收服務回應 HTTP ${response.status}`);
            offset = end;
        }
        uploadStatus.textContent = `已完成，上傳檔名 ${uploadId}.mp4`;
    } catch (error) {
        uploadStatus.textContent = `上傳失敗（${error.message}）。確認接收服務已啟動，再按一次繼續。`;
        uploadButton.disabled = false;
    } finally {
        fileInput.disabled = false;
    }
});
