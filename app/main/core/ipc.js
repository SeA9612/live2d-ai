'use strict';
// 렌더러 ↔ 메인 연결. 렌더러는 허용된 이벤트만 버스로 보낼 수 있고,
// 메인은 렌더러에 필요한 이벤트만 전달한다.
const { ipcMain, BrowserWindow } = require('electron');

// 렌더러 → 메인 허용 이벤트
const FROM_RENDERER = new Set([
  'user.text',
  'char.clicked', 'char.dragged', 'char.hover',
  'tts.playing', 'tts.stopped', 'tts.error',
  'tts.lip', // 입 모양 값 {v: 0~1}, 재생 중 초당 약 30번. 3D 캐릭터 연결이 받는다

  'mic.audioLevel',
  'parts.capabilities',
  'renderer.ready', 'renderer.error',
  'ui.command',
]);

// 메인 → 렌더러 전달 이벤트
const TO_RENDERER = new Set([
  'char.state', 'char.expression', 'char.motion', 'char.pose', 'char.lookAt',
  'reply.start', 'reply.text', 'reply.end',
  'tts.audio', 'tts.stop',
  'voice.partial', 'voice.final', 'voice.status',
  'settings.changed',
  'parts.load',
  'screen.preview', 'screen.status',
  'memory.notice', 'command.result',
  'llm.status', 'app.error', 'app.notice',
  'chat.message', 'window.state', 'timer.alert',
]);

const handlers = new Map();

function init(ctx) {
  const { bus } = ctx;

  ipcMain.on('bus:emit', (event, type, payload) => {
    if (!FROM_RENDERER.has(type)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    bus.emitEvent(type, { ...(payload || {}), windowRole: win && win.__role });
  });

  ipcMain.handle('rpc', async (_event, name, args) => {
    const h = handlers.get(name);
    if (!h) throw new Error(`알 수 없는 요청: ${name}`);
    return h(args || {});
  });

  bus.on('*', (ev) => {
    if (!TO_RENDERER.has(ev.type)) return;
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed() || w.webContents.isCrashed()) continue;
      try {
        w.webContents.send('bus:event', ev);
      } catch { /* 창이 닫히는 중이면 건너뜀 */ }
    }
  });
}

// 메인 모듈이 렌더러 요청 처리기를 등록한다. 예: handle('settings.all', () => ...)
function handle(name, fn) {
  if (handlers.has(name)) throw new Error(`중복 등록: ${name}`);
  handlers.set(name, fn);
}

// 렌더러가 메인 → 렌더러 전달 이벤트를 추가할 때 사용
function allowToRenderer(type) { TO_RENDERER.add(type); }
function allowFromRenderer(type) { FROM_RENDERER.add(type); }

module.exports = { init, handle, allowToRenderer, allowFromRenderer };
