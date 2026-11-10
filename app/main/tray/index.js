'use strict';
// 알림 영역 아이콘 + 메뉴. 캐릭터 오른쪽 클릭(ui.command contextMenu)에도 같은 메뉴를 띄운다.
const { app, Tray, Menu, nativeImage } = require('electron');
const { createTrayImage } = require('./icon');

// 현재 설정을 반영한 메뉴 항목(순수 데이터). 테스트에서도 쓴다.
function buildTemplate(get, act) {
  const hidden = !!get('window.hidden');
  const onTop = !!get('window.alwaysOnTop');
  return [
    { id: 'chat', label: '대화 창 열기', click: () => act('openChat') },
    { id: 'settings', label: '설정 열기', click: () => act('openSettings') },
    { type: 'separator' },
    { id: 'hidden', label: hidden ? '다시 나오기' : '숨기기', click: () => act('toggle', 'window.hidden') },
    { id: 'clickThrough', label: get('window.clickThrough') ? '클릭 통과 끄기' : '클릭 통과 켜기', click: () => act('toggle', 'window.clickThrough') },
    { id: 'alwaysOnTop', label: '항상 위', type: 'checkbox', checked: onTop, click: () => act('toggle', 'window.alwaysOnTop') },
    { id: 'sendToBack', label: '뒤로 보내기', enabled: !onTop && !hidden, click: () => act('sendToBack') },
    { type: 'separator' },
    { id: 'mic', label: get('mic.enabled') ? '마이크 끄기' : '마이크 켜기', click: () => act('toggle', 'mic.enabled') },
    { id: 'voiceOut', label: '음성 출력', type: 'checkbox', checked: !!get('voice.outputEnabled'), click: () => act('toggle', 'voice.outputEnabled') },
    { id: 'focus', label: '집중 모드', type: 'checkbox', checked: !!get('focusMode'), click: () => act('toggle', 'focusMode') },
    { id: 'roam', label: '자동 돌아다니기', type: 'checkbox', checked: !!get('window.roam'), click: () => act('toggle', 'window.roam') },
    { type: 'separator' },
    { id: 'quit', label: '종료', click: () => act('quit') },
  ];
}

const WATCH = new Set(['window.hidden', 'window.clickThrough', 'window.alwaysOnTop', 'mic.enabled',
  'voice.outputEnabled', 'focusMode', 'window.roam', 'character.name']);

function init(ctx) {
  const { bus, settings } = ctx;
  const winMod = () => ctx.modules.window;

  function act(kind, key) {
    try {
      if (kind === 'toggle') settings.set(key, !settings.get(key));
      else if (kind === 'openSettings') bus.emitEvent('ui.openSettings', {});
      else if (kind === 'openChat') bus.emitEvent('ui.openChat', {});
      else if (kind === 'sendToBack') { const w = winMod(); if (w) w.sendToBack(); }
      else if (kind === 'quit') app.quit();
    } catch (err) {
      bus.emitEvent('app.error', { area: 'tray', message: err.message });
    }
  }

  let menu = null;
  function rebuild() {
    menu = Menu.buildFromTemplate(buildTemplate((k) => settings.get(k), act));
    if (tray && !tray.isDestroyed()) {
      tray.setContextMenu(menu);
      tray.setToolTip(`${settings.get('character.name') || 'live2d-ai'}${settings.get('window.hidden') ? ' (숨김)' : ''}`);
    }
    return menu;
  }

  const tray = new Tray(createTrayImage(nativeImage));
  rebuild();
  // 왼쪽 클릭: 숨어 있으면 다시 나오고, 아니면 메뉴
  tray.on('click', () => {
    if (settings.get('window.hidden')) settings.set('window.hidden', false);
    else tray.popUpContextMenu(menu);
  });

  bus.on('settings.changed', (ev) => { if (WATCH.has(ev.key)) rebuild(); });

  bus.on('ui.command', (ev) => {
    if (ev.name !== 'contextMenu') return;
    const w = winMod() && winMod().getCharacterWindow();
    if (w && !w.isDestroyed()) menu.popup({ window: w });
    else tray.popUpContextMenu(menu);
  });

  bus.on('app.quitting', () => { if (!tray.isDestroyed()) tray.destroy(); });

  return { tray, rebuild, getMenu: () => menu, buildTemplate };
}

module.exports = { init, buildTemplate };
