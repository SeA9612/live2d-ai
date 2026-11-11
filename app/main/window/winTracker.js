'use strict';
// 다른 프로그램 창 목록·추적. 좌표는 DIP로 돌려준다(물리 픽셀은 physRect).
// 추적 중인 창은 약 15Hz로 확인해 window.targetChanged를 낸다.
const win32 = require('./win32');
const geo = require('./geometry');

const EXCLUDE_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow', 'NotifyIconOverflowWindow',
]);
const WS_EX_TOOLWINDOW = 0x80;
const WS_EX_APPWINDOW = 0x40000;

function createTracker({ bus, screen, ownPid = process.pid, intervalMs = 66 }) {
  const tracked = new Map(); // hwnd → { last, timer }

  // 물리 → DIP. Electron 함수 우선, 없으면 직접 계산.
  function toDip(r) {
    if (!r) return null;
    try {
      if (screen && screen.screenToDipRect) return screen.screenToDipRect(null, r);
    } catch { /* 아래 계산 */ }
    return geo.physToDipRect(displayMaps(), r);
  }

  function displayMaps() {
    if (!screen) return [];
    return screen.getAllDisplays().map((d) => ({
      dip: d.bounds,
      phys: screen.dipToScreenRect ? screen.dipToScreenRect(null, d.bounds) : d.bounds,
      scaleFactor: d.scaleFactor,
    }));
  }

  function info(hwnd, z = 0) {
    if (!win32.isWindow(hwnd)) return null;
    const phys = win32.frameRect(hwnd);
    const minimized = win32.isIconic(hwnd);
    return {
      hwnd,
      title: win32.windowText(hwnd),
      className: win32.className(hwnd),
      pid: win32.processId(hwnd),
      visible: win32.isVisible(hwnd),
      cloaked: win32.isCloaked(hwnd),
      minimized,
      maximized: !minimized && win32.isZoomed(hwnd), // 최대화 창은 위에 앉을 자리가 없다(명령 팀 앉기 판단)
      physRect: phys,
      rect: minimized ? null : toDip(phys),
      z,
    };
  }

  // 작업 표시줄에 보일 만한 일반 프로그램 창만
  function isAppWindow(hwnd) {
    if (!win32.isVisible(hwnd) || win32.isCloaked(hwnd)) return false;
    const ex = win32.exStyle(hwnd);
    if ((ex & WS_EX_TOOLWINDOW) && !(ex & WS_EX_APPWINDOW)) return false;
    if (win32.owner(hwnd) && !(ex & WS_EX_APPWINDOW)) return false;
    if (EXCLUDE_CLASSES.has(win32.className(hwnd))) return false;
    if (!win32.windowText(hwnd)) return false;
    return win32.processId(hwnd) !== ownPid;
  }

  // 위(앞)에서 아래(뒤) 순서
  function listWindows({ includeMinimized = true } = {}) {
    const out = [];
    let z = 0;
    for (const h of win32.enumWindows()) {
      if (!isAppWindow(h)) continue;
      const i = info(h, z++);
      if (!i || (!includeMinimized && i.minimized)) continue;
      if (!i.minimized && (!i.physRect || i.physRect.width <= 0 || i.physRect.height <= 0)) continue;
      out.push(i);
    }
    return out;
  }

  function getWindow(hwnd) { return info(Number(hwnd)); }

  // DIP 점 아래 가장 앞의 창
  function windowAtPoint(p) {
    return listWindows({ includeMinimized: false }).find((w) => w.rect && geo.contains(w.rect, p)) || null;
  }

  function sameRect(a, b) {
    return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  }

  function poll(hwnd) {
    const t = tracked.get(hwnd);
    if (!t) return;
    const emit = (state, rect) => bus.emitEvent('window.targetChanged', { hwnd, rect, state });
    if (!win32.isWindow(hwnd)) {
      untrack(hwnd);
      emit('closed', null);
      return;
    }
    const minimized = win32.isIconic(hwnd) || !win32.isVisible(hwnd) || win32.isCloaked(hwnd);
    if (minimized) {
      if (!t.minimized) { t.minimized = true; emit('minimized', null); }
      return;
    }
    const rect = toDip(win32.frameRect(hwnd));
    if (t.minimized) {
      t.minimized = false; t.last = rect;
      emit('restored', rect);
      return;
    }
    if (!sameRect(rect, t.last)) { t.last = rect; emit('moved', rect); }
  }

  function track(hwnd) {
    hwnd = Number(hwnd);
    if (tracked.has(hwnd)) return getWindow(hwnd);
    const i = getWindow(hwnd);
    if (!i) return null;
    const t = { last: i.rect, minimized: i.minimized };
    t.timer = setInterval(() => poll(hwnd), intervalMs);
    tracked.set(hwnd, t);
    return i;
  }

  function untrack(hwnd) {
    const t = tracked.get(Number(hwnd));
    if (!t) return;
    clearInterval(t.timer);
    tracked.delete(Number(hwnd));
  }

  function stopAll() { for (const h of [...tracked.keys()]) untrack(h); }

  return {
    listWindows, getWindow, windowAtPoint, track, untrack, stopAll, toDip,
    isTracking: (h) => tracked.has(Number(h)),
    available: win32.available,
  };
}

module.exports = { createTracker, EXCLUDE_CLASSES };
