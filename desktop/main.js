const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const { stat } = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const BUILD_ID = 'traffic-pipeline-2026-12-14';
const SERVER_URL = process.env.ROADGUARD_SERVER_URL || 'http://127.0.0.1:8000';
const EXTERNAL_SERVER_URL = process.env.ROADGUARD_SERVER_URL;
const PYTHON = process.env.ROADGUARD_PYTHON || 'python';
let serverProcess = null;
let quitting = false;
const requestedMode = process.argv.find((arg) => arg.startsWith('--mode='))?.split('=')[1];
const MODE = requestedMode === 'user' ? 'user' : 'debug';

function healthCheck() {
  return new Promise((resolve) => {
    const request = http.get(`${SERVER_URL}/health`, { timeout: 1000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          resolve(response.statusCode === 200 && health.build === BUILD_ID);
        } catch (_) {
          resolve(false);
        }
      });
    });
    request.on('error', () => resolve(false));
    request.on('timeout', () => { request.destroy(); resolve(false); });
  });
}

async function waitForServer(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await healthCheck()) return;
    if (serverProcess?.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`RoadGuard service did not become healthy within ${timeoutMs / 1000} seconds.`);
}

function startServer() {
  if (serverProcess) return;
  serverProcess = spawn(PYTHON, ['server.py'], {
    cwd: PROJECT_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1' },
  });
  serverProcess.stdout.on('data', (chunk) => console.log(`[RoadGuard] ${chunk}`));
  serverProcess.stderr.on('data', (chunk) => console.error(`[RoadGuard] ${chunk}`));
  serverProcess.on('error', (error) => console.error('Could not start RoadGuard service:', error));
  serverProcess.on('exit', (code) => {
    if (!quitting && code !== 0) console.error(`RoadGuard service exited with ${code}.`);
    serverProcess = null;
  });
}

function stopServer() {
  if (serverProcess && serverProcess.exitCode === null) serverProcess.kill();
  serverProcess = null;
}

function setSharedVideo(videoPath) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ path: videoPath });
    const target = new URL(`${SERVER_URL}/video-source`);
    const request = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname,
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 5000,
    }, (response) => {
      let output = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { output += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error(output || `HTTP ${response.statusCode}`));
        try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('選取影片逾時')));
    request.end(body);
  });
}

ipcMain.handle('roadguard:choose-video', async (_event, language) => {
  const english = language === 'en';
  const selected = await dialog.showOpenDialog({
    title: english ? 'Select video' : '選擇影片', properties: ['openFile'],
    filters: [{ name: english ? 'Videos' : '影片', extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm'] }],
  });
  if (selected.canceled || !selected.filePaths[0]) return { canceled: true };
  const filePath = selected.filePaths[0];
  const { size, mtimeMs } = await stat(filePath);
  const result = await setSharedVideo(filePath);
  return { canceled: false, ...result, size, lastModified: Math.trunc(mtimeMs) };
});

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 960,
    minHeight: 680,
    backgroundColor: '#09111c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.loadURL(MODE === 'user' ? `${SERVER_URL}/user/` : SERVER_URL);
}

app.whenReady().then(async () => {
  try {
    // Never silently attach the UI to an older server: its API may return a
    // valid HTTP 200 while missing current detection and diagnostic fields.
    const compatible = await healthCheck();
    if (!compatible && EXTERNAL_SERVER_URL) {
      throw new Error(`ROADGUARD_SERVER_URL does not provide ${BUILD_ID}: ${EXTERNAL_SERVER_URL}`);
    }
    if (!compatible) startServer();
    await waitForServer();
    createWindow();
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      title: 'RoadGuard 無法啟動',
      message: '本機分析服務未能啟動。',
      detail: `${error.message}\n\nPython: ${PYTHON}`,
    });
    app.quit();
  }
});

app.on('before-quit', () => { quitting = true; stopServer(); });
app.on('window-all-closed', () => app.quit());
