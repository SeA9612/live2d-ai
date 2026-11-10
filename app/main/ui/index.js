'use strict';
// 설정 창과 채팅 창. 각 팀의 설정 화면은 app/renderer/settings/<page>.html 로 두고 여기서 묶는다.
const path = require('path');
const { BrowserWindow, globalShortcut, Notification } = require('electron');

const RENDERER = path.join(__dirname, '..', '..', 'renderer');
const PRELOAD = path.join(__dirname, '..', '..', 'preload.js');

function init(ctx) {
  const { bus, settings, ipc } = ctx;
  let settingsWin = null;
  let chatWin = null;
  const chatLog = []; // 이번 실행 중 표시용(저장은 기억 모듈 담당)

  function openSettings(page = 'general') {
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.webContents.send('settings:page', page);
      settingsWin.show();
      settingsWin.focus();
      return;
    }
    settingsWin = new BrowserWindow({
      width: 980,
      height: 720,
      title: '라이브 2D AI 설정',
      autoHideMenuBar: true,
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true, // 각 설정 화면(iframe)에서도 preload API 사용
      },
    });
    settingsWin.__role = 'settings';
    settingsWin.loadFile(path.join(RENDERER, 'settings', 'index.html'), { query: { page } });
    settingsWin.on('closed', () => { settingsWin = null; });
  }

  function openChat() {
    if (chatWin && !chatWin.isDestroyed()) {
      chatWin.show();
      chatWin.focus();
      return;
    }
    chatWin = new BrowserWindow({
      width: 420,
      height: 600,
      title: '대화',
      autoHideMenuBar: true,
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false },
    });
    chatWin.__role = 'chat';
    chatWin.loadFile(path.join(RENDERER, 'chat', 'index.html'));
    chatWin.on('closed', () => { chatWin = null; });
  }

  bus.on('ui.openSettings', (ev) => openSettings(ev.page || 'general'));
  bus.on('ui.openChat', () => openChat());
  bus.on('ui.command', (ev) => {
    if (ev.name === 'openChat') openChat();
    if (ev.name === 'openSettings') openSettings(ev.page || 'general');
  });

  bus.on('chat.message', (ev) => {
    chatLog.push({ role: ev.role, text: ev.text, ts: ev.ts, kind: ev.kind, source: ev.source });
    if (chatLog.length > 200) chatLog.shift();
  });

  // ───── 사용자 알림: 오류·저장 위치·로그인·한도 문제를 화면에 보여 준다 ─────
  // 같은 내용은 10분에 한 번만. 중요한 것은 Windows 알림도 띄운다.
  const lastShown = new Map();
  function notify(message, { important = false, key = message } = {}) {
    if (!message) return;
    const now = Date.now();
    if (lastShown.has(key) && now - lastShown.get(key) < 10 * 60_000) return;
    lastShown.set(key, now);
    bus.emitEvent('chat.message', { role: 'system', text: message, kind: 'notice' });
    bus.emitEvent('app.notice', { message, important, viaChat: true });
    if (important && Notification.isSupported()) {
      try { new Notification({ title: '라이브 2D AI', body: message }).show(); } catch { /* 알림 실패 무시 */ }
    }
  }

  // 다른 모듈이 직접 낸 알림(예: 시작할 때 음성 미설치)도 대화 기록에 남겨, 나중에 대화 창을 열어도 보이게 한다.
  bus.on('app.notice', (ev) => {
    if (ev.viaChat || !ev.message) return;
    chatLog.push({ role: 'system', text: ev.message, ts: ev.ts, kind: 'notice' });
    if (chatLog.length > 200) chatLog.shift();
  });

  const AREA_LABEL ={ memory: '기억 저장', settings: '설정 저장', parts: '캐릭터 표시', voice: '음성', llm: 'AI 연결', screen: '화면 함께 보기' };
  bus.on('app.error', (ev) => {
    const area = String(ev.area || '').replace(/^\.\//, '');
    const label = AREA_LABEL[area] || area || '프로그램';
    notify(`${label}에 문제가 생겼어요: ${ev.message || '알 수 없는 오류'}`, { key: `err:${area}:${ev.message}` });
  });
  bus.on('persona.saveFailed', (ev) => {
    notify(`성격을 저장하지 못했어요${ev && ev.message ? `(${ev.message})` : ''}. 지금 대화에는 적용되지만 다시 실행하면 이전 성격으로 돌아갈 수 있어요.`,
      { important: true, key: 'persona:save' });
  });
  bus.on('memory.locationProblem', (ev) => {
    notify(`기억을 저장할 수 없어요(${ev.dir}). 기록은 버리지 않고 보관 중이에요. 설정 > 기억에서 저장 위치를 바꿔 주세요.`,
      { important: true, key: `loc:${ev.dir}` });
  });
  bus.on('llm.status', (ev) => {
    if (ev.state === 'logged_out') notify(`${ev.provider === 'codex' ? 'ChatGPT(Codex)' : 'Claude'} 로그인이 필요해요. 설정 > AI 연결에서 확인해 주세요.`, { important: true, key: `llm:lo:${ev.provider}` });
    else if (ev.state === 'limited') notify(`${ev.provider === 'codex' ? 'ChatGPT(Codex)' : 'Claude'} 구독 사용량이 거의 찼어요. 추가 결제 없이 아껴 쓰는 모드로 바꿨어요.`, { key: `llm:lim:${ev.provider}` });
  });

  bus.on('app.ready', () => {
    const p = settings.getLoadProblem && settings.getLoadProblem();
    if (p) notify(p, { important: true });
  });

  // 설정 화면에서 "변경 버리기/적용 후 닫기"를 고른 뒤 창을 닫는다(미적용 확인을 다시 묻지 않음).
  ipc.handle('ui.closeSettings', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.destroy();
    return true;
  });
  ipc.handle('settings.all', () => settings.all());
  ipc.handle('settings.set', ({ key, value }) => settings.set(key, value));
  // 재실행 직후에는 이번 실행 기록이 없으므로 기억의 최근 대화를 보여 준다(잊은 내용은 기억 모듈이 걸러 줌).
  ipc.handle('chat.history', async () => {
    if (chatLog.some((m) => m.role !== 'system')) return chatLog.slice();
    const memory = ctx.modules.memory;
    if (!memory || !memory.getContext) return chatLog.slice();
    try {
      const c = await memory.getContext({ query: '', maxChars: 4000 });
      const past = (c.recentTurns || []).slice(-30).map((t) => ({ role: t.role, text: t.text, ts: t.ts, source: t.source, past: true }));
      return past.concat(chatLog);
    } catch { return chatLog.slice(); }
  });
  ipc.handle('ui.open', ({ what, page }) => {
    if (what === 'chat') openChat();
    else openSettings(page);
    return true;
  });

  bus.on('app.ready', () => {
    try {
      globalShortcut.register('Ctrl+Alt+C', openChat);
    } catch { /* 단축키 충돌 시 무시 */ }
  });
  bus.on('app.quitting', () => globalShortcut.unregister('Ctrl+Alt+C'));

  return { openSettings, openChat };
}

module.exports = { init };
