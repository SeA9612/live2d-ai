'use strict';
// 설정 창과 채팅 창. 각 팀의 설정 화면은 app/renderer/settings/<page>.html 로 두고 여기서 묶는다.
const path = require('path');
const { BrowserWindow, globalShortcut } = require('electron');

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
    chatLog.push({ role: ev.role, text: ev.text, ts: ev.ts, kind: ev.kind });
    if (chatLog.length > 200) chatLog.shift();
  });

  ipc.handle('settings.all', () => settings.all());
  ipc.handle('settings.set', ({ key, value }) => settings.set(key, value));
  ipc.handle('chat.history', () => chatLog.slice());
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
