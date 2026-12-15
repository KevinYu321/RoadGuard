/* Keep the selected video available across the two pages of the local UI. */
const RoadGuardVideo = (() => {
  const playbackKey = 'roadguard-video-playback-v2';
  const storeName = 'videos';

  function useVideoStore(mode, operation) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('roadguard-video-source', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(storeName, mode);
        const result = operation(tx.objectStore(storeName));
        tx.oncomplete = () => { db.close(); resolve(result.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  }

  function pickFile(input) {
    return new Promise(resolve => {
      function finish() {
        input.removeEventListener('change', finish);
        input.removeEventListener('cancel', finish);
        resolve(input.files[0] || null);
      }
      input.value = '';
      input.addEventListener('change', finish);
      input.addEventListener('cancel', finish);
      input.click();
    });
  }

  async function pick(input) {
    const token = globalThis.crypto?.randomUUID?.() || `video-${Date.now()}-${Math.random()}`;
    if (window.roadguardDesktop?.chooseVideo) {
      const selected = await window.roadguardDesktop.chooseVideo(RoadGuardLanguage.current);
      if (selected.canceled) return null;
      const { name, size, lastModified } = selected;
      return { type: 'desktop', token, name, size, lastModified };
    }
    const file = await pickFile(input);
    if (!file) return null;
    await useVideoStore('readwrite', store => {
      store.clear();
      return store.put(file, token);
    });
    return { type: 'browser', token, name: file.name, size: file.size, lastModified: file.lastModified };
  }

  async function open(source) {
    if (source.type === 'desktop') return `/media/current?v=${encodeURIComponent(source.token)}`;
    const file = await useVideoStore('readonly', store => store.get(source.token));
    if (!file) throw new Error('找不到已選取的影片，請重新選擇。');
    return URL.createObjectURL(file);
  }

  function remember(source, time = 0, playing = false) {
    sessionStorage.setItem(playbackKey, JSON.stringify({ source, time, playing }));
  }

  function saved() {
    try { return JSON.parse(sessionStorage.getItem(playbackKey) || 'null'); }
    catch (_) { return null; }
  }

  function identifier(source) {
    return source?.name && Number.isFinite(source.size) && Number.isFinite(source.lastModified)
      ? JSON.stringify([source.name, source.size, source.lastModified]) : null;
  }

  return { pick, open, remember, saved, identifier };
})();
