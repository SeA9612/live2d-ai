'use strict';
// 전체화면 프로그램 감시. 캐릭터가 있는 모니터를 다른 프로그램이 전체화면으로 덮으면 onChange(true).
const win32 = require('./win32');
const geo = require('./geometry');

const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

function createFullscreenWatcher({ getCharacterPhysRect, onChange, ownPid = process.pid, intervalMs = 1000 }) {
  let timer = null;
  let active = false;
  let lastInfo = null;

  function check() {
    if (!win32.available()) return false;
    const fg = win32.foreground();
    if (!fg) return false;
    const cls = win32.className(fg);
    if (SHELL_CLASSES.has(cls)) return false;
    if (win32.processId(fg) === ownPid) return active; // 우리 창이 앞이면 상태 유지
    if (!win32.isVisible(fg) || win32.isIconic(fg)) return false;
    const mon = win32.monitorOf(fg);
    const rect = win32.windowRect(fg);
    if (!mon || !geo.isFullscreenWindow({ rect, monitor: mon.monitor, style: win32.style(fg), zoomed: win32.isZoomed(fg) })) return false;
    const ch = getCharacterPhysRect();
    lastInfo = { hwnd: fg, className: cls, monitor: mon.monitor };
    // 캐릭터가 그 모니터에 있을 때만
    return !!ch && geo.intersectArea(ch, mon.monitor) > 0;
  }

  // 지금 앞 창이 전체화면이면 그 모니터(물리 픽셀). 캐릭터 위치와 무관(모니터 이동 전 안내용)
  function foregroundFullscreen() {
    try {
      if (!win32.available()) return null;
      const fg = win32.foreground();
      if (!fg || SHELL_CLASSES.has(win32.className(fg)) || win32.processId(fg) === ownPid) return null;
      if (!win32.isVisible(fg) || win32.isIconic(fg)) return null;
      const mon = win32.monitorOf(fg);
      const rect = win32.windowRect(fg);
      if (!mon || !geo.isFullscreenWindow({ rect, monitor: mon.monitor, style: win32.style(fg), zoomed: win32.isZoomed(fg) })) return null;
      return mon.monitor;
    } catch { return null; }
  }

  function tick() {
    let now = false;
    try { now = check(); } catch (err) { console.warn('[fullscreen] 확인 실패', err.message); }
    if (now !== active) {
      active = now;
      onChange(active, lastInfo);
    }
  }

  return {
    start() { if (!timer) { timer = setInterval(tick, intervalMs); tick(); } },
    stop() {
      clearInterval(timer); timer = null;
      if (active) { active = false; onChange(false, null); }
    },
    isActive: () => active,
    foregroundFullscreen,
    checkNow: tick,
  };
}

module.exports = { createFullscreenWatcher, SHELL_CLASSES };
