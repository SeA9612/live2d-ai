'use strict';
// 소리 담당 창: 화면에 보이지 않는 창 하나가 마이크 수집·TTS 재생·입 모양 값(tts.lip)을 맡는다.
// 캐릭터는 3D(MateEngine)가 그리지만, 마이크와 재생은 같은 Chromium 창에 있어야 에코 제거가 된다
// (docs/설계/01-3D-캐릭터-연결.md 9.1). 그래서 예전 Live2D 캐릭터 창에서 소리 부분만 떼어 낸 것이다.
const path = require('path');
const { BrowserWindow } = require('electron');

const RELOAD_DELAY_MS = 1000;

function init(ctx) {
  const { bus } = ctx;
  let win = null;
  let quitting = false;

  function create() {
    win = new BrowserWindow({
      width: 320, height: 200,
      show: false,            // 끝까지 보이지 않는다
      focusable: false,
      skipTaskbar: true,
      title: '소리 담당',
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        // 보이지 않는 창이라도 입 모양(16ms)·재생 진행(200ms) 타이머가 느려지면 안 된다
        backgroundThrottling: false,
      },
    });
    win.__role = 'audio';
    win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'audio', 'index.html'));

    // 창이 안 보이니 문제를 알 수 있게 렌더러의 경고·오류와 [voice] 기록을 메인 기록에 남긴다
    win.webContents.on('console-message', (event, ...rest) => {
      const d = event && typeof event.message === 'string' ? event : { level: rest[0], message: rest[1] };
      const text = String(d.message || '');
      const level = typeof d.level === 'string' ? d.level : ['debug', 'info', 'warning', 'error'][d.level] || 'info';
      if (level === 'warning' || level === 'error' || text.startsWith('[voice]')) console.log(`[audiohost] ${text}`);
    });

    win.webContents.on('render-process-gone', (_e, details) => {
      if (quitting) return;
      console.error('[audiohost] 렌더러 종료', details.reason);
      bus.emitEvent('app.error', { area: 'audiohost', message: `소리 담당 창이 멈춰 다시 불러옵니다(${details.reason})` });
      setTimeout(() => { if (win && !win.isDestroyed()) win.reload(); }, RELOAD_DELAY_MS);
    });

    win.on('closed', () => {
      win = null;
      if (!quitting) setTimeout(create, RELOAD_DELAY_MS); // 닫히면 마이크·음성이 모두 멈추므로 다시 만든다
    });
  }

  // 창이 보이지 않으므로 상태를 물어볼 수 있게 한다(진단·시험용)
  async function state() {
    if (!win || win.isDestroyed()) return null;
    try { return await win.webContents.executeJavaScript('window.voiceClient ? window.voiceClient.state() : null'); } catch { return null; }
  }

  bus.on('app.quitting', () => { quitting = true; });
  create();

  if (process.env.L2D_AUDIO_DEBUG) {
    setInterval(async () => console.log('[audiohost] 상태', JSON.stringify(await state())), 10000).unref();
  }

  return { getWindow: () => win, state };
}

module.exports = { init };
