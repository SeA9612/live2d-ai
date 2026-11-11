'use strict';
// 캐릭터 창: 투명·테두리 없음·픽셀 단위 클릭 통과·끌어서 옮기기·크기·위치 저장·
// 항상 위/뒤로 보내기·전체화면 자동 숨김·화면 변경 대응. 위치 동작은 placement.js.
const path = require('path');
const { BrowserWindow, screen } = require('electron');
const geo = require('./geometry');
const win32 = require('./win32');
const { createTracker } = require('./winTracker');
const { Placement } = require('./placement');
const { createFullscreenWatcher } = require('./fullscreen');

const BASE_SIZE = { width: 400, height: 700 }; // 배율 1일 때 DIP
const DRAG_MS = 16;

// 렌더러가 기준점을 알려주기 전 기본값(창 기준 비율)
function defaultAnchors(size) {
  return {
    feet: { x: size.width * 0.5, y: size.height * 0.97 },
    seat: { x: size.width * 0.5, y: size.height * 0.62 },
    leanElbow: { x: size.width * 0.68, y: size.height * 0.45 },
    floorFeet: { x: size.width * 0.5, y: size.height * 0.78 }, // 바닥 앉기 자세의 발끝
  };
}

function init(ctx) {
  const { bus, settings, ipc } = ctx;
  const hideReasons = new Set();
  let win = null;
  let hwnd = 0;
  let hover = false;
  let drag = null;
  let caps = null; // { anchors, size, canWalk, canSit, canLean }
  let persistTimer = null;
  let curSize = sizeFor(settings.get('window.scale'));

  function sizeFor(scale) {
    const s = typeof scale === 'number' ? scale : 1;
    return { width: Math.round(BASE_SIZE.width * s), height: Math.round(BASE_SIZE.height * s) };
  }

  // 모니터 번호는 Windows 디스플레이 번호(\\.\DISPLAYn, 보통 주 모니터 = 1)를 따른다. 화면 구성이 바뀌면 다시 읽는다.
  let monitorCache = null;
  function windowsNumbers() {
    if (!monitorCache) monitorCache = win32.monitors();
    return monitorCache;
  }
  function getDisplays() {
    const primaryId = screen.getPrimaryDisplay().id;
    const mons = windowsNumbers();
    return geo.sortDisplays(screen.getAllDisplays().map((d) => {
      let phys = d.bounds;
      try { if (screen.dipToScreenRect) phys = screen.dipToScreenRect(null, d.bounds); } catch { /* DIP 그대로 */ }
      const m = mons.find((x) => x.monitor.x === phys.x && x.monitor.y === phys.y);
      return {
        id: d.id, label: d.label, bounds: d.bounds, workArea: d.workArea,
        scaleFactor: d.scaleFactor, primary: d.id === primaryId, number: m ? m.number : null,
      };
    }));
  }

  function anchors() {
    const def = defaultAnchors(curSize);
    if (!caps || !caps.anchors) return def;
    const scaled = geo.scaleAnchors(caps.anchors, caps.size, curSize);
    return { ...def, ...scaled };
  }

  function getBounds() {
    if (!win || win.isDestroyed()) return { x: 0, y: 0, ...curSize };
    const b = win.getBounds();
    return { x: b.x, y: b.y, width: curSize.width, height: curSize.height };
  }

  // 크기를 함께 지정해 모니터를 넘을 때 크기가 바뀌지 않게 한다
  function setPosition(x, y) {
    if (!win || win.isDestroyed()) return;
    win.setBounds({ x: Math.round(x), y: Math.round(y), width: curSize.width, height: curSize.height });
  }

  // ───── 창 만들기 ─────
  const displays0 = getDisplays();
  const start = geo.restorePosition(settings.get('window.bounds'), displays0, curSize);
  if (start.recovered) {
    // 기본 위치는 발이 작업 영역 바닥에 닿게
    const d = displays0.find((x) => x.id === start.displayId);
    start.y = geo.groundWindowY(d.workArea, defaultAnchors(curSize).feet.y);
  }
  win = new BrowserWindow({
    x: start.x, y: start.y, width: curSize.width, height: curSize.height,
    transparent: true, frame: false, hasShadow: false, thickFrame: false,
    skipTaskbar: true, resizable: false, maximizable: false, minimizable: false,
    fullscreenable: false, backgroundColor: '#00000000', show: false,
    alwaysOnTop: !!settings.get('window.alwaysOnTop'),
    title: settings.get('character.name') || 'live2d-ai',
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.__role = 'character';
  hwnd = win32.hwndFromBuffer(win.getNativeWindowHandle());
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'character', 'index.html'));
  win.once('ready-to-show', updateVisibility);
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[window] 렌더러 종료', details.reason);
    bus.emitEvent('app.error', { area: 'window', message: `캐릭터 화면이 멈춰 다시 불러옵니다(${details.reason})` });
    setTimeout(() => { if (win && !win.isDestroyed()) win.reload(); }, 1000);
  });
  win.on('move', schedulePersist);
  win.on('closed', () => { win = null; });

  const tracker = createTracker({ bus, screen });

  const placement = new Placement({
    bus, settings, tracker,
    host: {
      getBounds, setPosition, anchors, getDisplays,
      setOpacity: (v) => win && !win.isDestroyed() && win.setOpacity(v),
      isHidden: () => hideReasons.size > 0,
      hideReasons: () => [...hideReasons],
      isDragging: () => !!drag,
    },
  });

  // ───── 보이기/숨기기 ─────
  if (settings.get('window.hidden')) hideReasons.add('user');

  function updateVisibility() {
    if (!win || win.isDestroyed()) return;
    if (hideReasons.size) { if (win.isVisible()) win.hide(); }
    else if (!win.isVisible()) {
      win.showInactive();
      if (settings.get('window.alwaysOnTop')) win.setAlwaysOnTop(true, 'floating');
    }
    emitState();
  }

  // "항상 위"가 켜져 있는데 Windows에서 맨 위 표시가 빠지면(다른 창 뒤로 가려짐) 다시 맨 위로 올린다.
  const topmostTimer = setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible() || !settings.get('window.alwaysOnTop')) return;
    if (win32.ensureTopmost(hwnd)) console.log('[window] 맨 위 표시가 빠져 다시 올렸습니다');
  }, 2000);
  win.on('closed', () => clearInterval(topmostTimer));

  // emitState가 시작 직후(전체화면 감지)에도 불릴 수 있어 먼저 선언한다.
  let stateTimer = null;

  const fullscreen = createFullscreenWatcher({
    getCharacterPhysRect: () => {
      if (!win || win.isDestroyed()) return null;
      try { return screen.dipToScreenRect(win, win.getBounds()); } catch { return win.getBounds(); }
    },
    onChange: (on, info) => {
      if (on) hideReasons.add('fullscreen'); else hideReasons.delete('fullscreen');
      bus.emitEvent('window.fullscreen', { active: on, className: info && info.className });
      updateVisibility();
    },
  });
  if (settings.get('window.fullscreenHide') !== false) fullscreen.start();

  // ───── 마우스: 픽셀 단위 클릭 통과 ─────
  function applyMouse() {
    if (!win || win.isDestroyed()) return;
    if (settings.get('window.clickThrough')) win.setIgnoreMouseEvents(true);
    else if (hover || drag) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  const fromChar = (ev) => ev.windowRole === 'character';

  bus.on('char.hover', (ev) => {
    if (!fromChar(ev)) return;
    const v = !!ev.over;
    if (v === hover) return;
    hover = v;
    applyMouse();
  });

  // ───── 끌어서 옮기기: 시작만 렌더러가 알리고, 이후는 커서 위치를 직접 읽는다 ─────
  function endDrag() {
    if (!drag) return;
    clearInterval(drag.timer);
    drag = null;
    applyMouse();
    placement.ensureVisible();
    bus.emitEvent('char.pose', { pose: 'stand' });
    persistNow();
    emitState();
    placement.settleSoon(); // 공중에 놓였으면 잠시 뒤 아래 창 위 가장자리나 바닥으로(재검증 F6)
  }

  bus.on('char.dragged', (ev) => {
    if (!fromChar(ev) || !win) return;
    if (settings.get('window.clickThrough')) return;
    const phase = ev.phase;
    if (phase === 'start') {
      if (drag) return;
      placement.onUserDrag();
      const c = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const started = Date.now();
      drag = { offX: c.x - b.x, offY: c.y - b.y };
      applyMouse();
      bus.emitEvent('char.pose', { pose: 'drag' });
      drag.timer = setInterval(() => {
        const p = screen.getCursorScreenPoint();
        setPosition(p.x - drag.offX, p.y - drag.offY);
        // 렌더러가 end를 못 보낼 때(창 밖에서 버튼을 뗌) 대비
        if (Date.now() - started > 150 && win32.isLeftButtonDown() === false) endDrag();
      }, DRAG_MS);
    } else if (phase === 'move' && drag && !win32.available()) {
      setPosition(ev.screenX - drag.offX, ev.screenY - drag.offY);
    } else if (phase === 'end') {
      endDrag();
    }
  });

  bus.on('ui.command', (ev) => {
    if (ev.name === 'scale' && typeof ev.delta === 'number') {
      const cur = settings.get('window.scale') || 1;
      placement.setScale(Math.round((cur + ev.delta) * 100) / 100);
    }
  });

  bus.on('parts.capabilities', (ev) => {
    if (!fromChar(ev)) return;
    const a = ev.anchors || {};
    const valid = {};
    for (const k of ['feet', 'seat', 'leanElbow', 'floorFeet']) {
      if (a[k] && Number.isFinite(a[k].x) && Number.isFinite(a[k].y)) valid[k] = { x: a[k].x, y: a[k].y };
    }
    caps = {
      anchors: valid,
      size: { ...curSize }, // 렌더러가 보고한 시점의 창 크기
      canWalk: ev.canWalk !== false, canSit: ev.canSit !== false, canLean: ev.canLean !== false,
    };
  });

  // ───── 설정 변경 ─────
  function applyScale(scale) {
    if (!win || win.isDestroyed()) return;
    const b = getBounds();
    const a0 = anchors();
    const feet = { x: b.x + a0.feet.x, y: b.y + a0.feet.y };
    curSize = sizeFor(scale);
    const a1 = anchors();
    setPosition(feet.x - a1.feet.x, feet.y - a1.feet.y);
    placement.ensureVisible();
    emitState();
  }

  bus.on('settings.changed', ({ key, value }) => {
    if (!win || win.isDestroyed()) return;
    switch (key) {
      case 'window.clickThrough': applyMouse(); emitState(); break;
      case 'window.alwaysOnTop': win.setAlwaysOnTop(!!value, 'floating'); emitState(); break;
      case 'window.hidden':
        if (value) hideReasons.add('user'); else hideReasons.delete('user');
        updateVisibility();
        break;
      case 'window.fullscreenHide':
        if (value === false) fullscreen.stop(); else fullscreen.start();
        break;
      case 'window.scale': applyScale(value); break;
      default: break;
    }
  });

  bus.on('app.showRequested', () => {
    settings.set('window.hidden', false);
    hideReasons.delete('user');
    updateVisibility();
  });

  // ───── 위치 저장 ─────
  function persistNow() {
    clearTimeout(persistTimer);
    if (!win || win.isDestroyed() || drag) return;
    const pose = placement.state.pose;
    if (pose === 'sit' || pose === 'sitFloor' || pose === 'lean' || pose === 'transition') return; // 서 있는 자리만 저장
    if (placement.isMidAir()) return; // 공중(끌어 놓은 곳·위 모서리)은 저장하지 않는다(F6)
    const b = getBounds();
    const d = geo.displayForRect(getDisplays(), b);
    settings.set('window.bounds', { x: b.x, y: b.y, displayId: d ? d.id : null });
  }

  function schedulePersist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 600);
  }

  // ───── 화면 구성 변경 ─────
  let displayTimer = null;
  const onDisplays = () => {
    monitorCache = null;
    clearTimeout(displayTimer);
    displayTimer = setTimeout(() => {
      const moved = placement.ensureVisible();
      if (moved) bus.emitEvent('app.notice', { message: '화면 구성이 바뀌어 캐릭터를 기본 화면으로 옮겼어요' });
      emitState();
    }, 300);
  };
  screen.on('display-added', onDisplays);
  screen.on('display-removed', onDisplays);
  screen.on('display-metrics-changed', onDisplays);

  // ───── 뒤로 보내기 ─────
  function sendToBack() {
    if (!win || win.isDestroyed()) return { ok: false, message: '창이 없어요' };
    if (settings.get('window.alwaysOnTop')) settings.set('window.alwaysOnTop', false);
    const done = win32.sendToBottom(hwnd);
    return done ? { ok: true, message: '뒤로 보냈어요' } : { ok: false, message: '뒤로 보내지 못했어요' };
  }

  // ───── 상태 ─────
  function state() {
    const b = getBounds();
    const d = geo.displayForRect(getDisplays(), b);
    return {
      bounds: b,
      displayId: d ? d.id : null,
      visible: !!(win && !win.isDestroyed() && win.isVisible()),
      hideReasons: [...hideReasons],
      scale: settings.get('window.scale'),
      clickThrough: !!settings.get('window.clickThrough'),
      alwaysOnTop: !!settings.get('window.alwaysOnTop'),
      hover, dragging: !!drag,
      fullscreen: fullscreen.isActive(),
      placement: placement.getState(),
      anchors: anchors(),
      win32: win32.available(),
    };
  }

  function emitState() {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(() => bus.emitEvent('window.state', state()), 50);
  }
  bus.on('window.placement', emitState);

  const pub = (w) => ({
    hwnd: w.hwnd, title: w.title, className: w.className, pid: w.pid,
    rect: w.rect, minimized: w.minimized, z: w.z,
  });
  ipc.handle('window.listDisplays', () => getDisplays().map((d, index) => ({ index, ...d })));
  ipc.handle('window.listWindows', () => tracker.listWindows().map(pub));
  ipc.handle('window.state', () => state());
  ipc.handle('window.sendToBack', () => sendToBack());

  bus.on('app.quitting', () => {
    persistNow();
    fullscreen.stop();
    tracker.stopAll();
    placement.dispose();
  });

  // 자동 실행 검사(개발용): L2D_WINDOW_TEST=검사 스크립트 경로
  if (process.env.L2D_WINDOW_TEST) {
    bus.once('app.ready', () => {
      try { require(path.resolve(process.env.L2D_WINDOW_TEST))(ctx); } catch (err) { console.error('[window test]', err); }
    });
  }

  if (start.recovered && settings.get('window.bounds')) {
    console.log('[window] 저장된 위치가 화면 밖이라 기본 위치로 옮김');
  }

  return {
    placement,
    tracker,
    getCharacterWindow: () => win,
    getHwnd: () => hwnd,
    getDisplays,
    sendToBack,
    state,
    anchors,
    // 지금 숨어 있는 이유: 'user'(숨어줘·트레이) | 'fullscreen'(전체화면 자동 숨김). 명령 답변이 솔직하도록 공개
    getHideReasons: () => [...hideReasons],
    // 그 모니터를 지금 전체화면 프로그램이 덮고 있고 전체화면 숨김이 켜져 있으면 true(명령 팀: 이동 전 안내)
    fullscreenOnDisplay: (displayId) => {
      if (settings.get('window.fullscreenHide') === false) return false;
      const mon = fullscreen.foregroundFullscreen();
      const d = getDisplays().find((x) => x.id === displayId);
      if (!mon || !d) return false;
      let phys = d.bounds;
      try { if (screen.dipToScreenRect) phys = screen.dipToScreenRect(null, d.bounds); } catch { /* DIP */ }
      return Math.abs(phys.x - mon.x) <= 2 && Math.abs(phys.y - mon.y) <= 2;
    },
    BASE_SIZE,
  };
}

module.exports = { init, defaultAnchors, BASE_SIZE };
