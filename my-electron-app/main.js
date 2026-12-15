// const { app, BrowserWindow } = require('electron');

// function createWindow() {
//     const win = new BrowserWindow({
//         width: 800,
//         height: 600
//     });

//     win.loadFile('index.html');
// }

// app.whenReady().then(createWindow);
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const bundledVideo = path.join(__dirname, 'dashvideo.mp4');
ipcMain.handle('video-size', async () => (await fs.stat(bundledVideo)).size);
ipcMain.handle('video-chunk', async (_, offset) => {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset');
    const file = await fs.open(bundledVideo);
    try {
        const buffer = Buffer.alloc(4 * 1024 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        return buffer.subarray(0, bytesRead);
    } finally {
        await file.close();
    }
});

function createWindow() {
    const win = new BrowserWindow({
        width: 1280,
        height: 720,
        autoHideMenuBar: true,
        webPreferences: { preload: path.join(__dirname, 'preload.js') }
    });

    win.loadFile('index.html');
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
