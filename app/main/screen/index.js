'use strict';
// 카테고리 6 — 선택한 모니터를 함께 보기.
// 구성: 숨은 캡처 창(getUserMedia로 모니터 영상 수신 → 5fps 축소 회색조 + 1fps JPEG를 메인으로) +
//       core.js(로컬 변화 감지·링 버퍼·LLM 분석·관찰) + 미리보기 창(같은 모니터를 실제 프레임레이트로 표시).
// 이미지·영상은 디스크에 저장하지 않는다. 공유 중지 시 캡처 창을 닫고 메모리의 화면 정보를 모두 지운다.
const path = require('path');
const { BrowserWindow, desktopCapturer, screen: eScreen, app } = require('electron');
const { createScreenCore } = require('./core');
const { orderDisplays } = require('./displays');

const RENDERER = path.join(__dirname, '..', '..', 'renderer');
const PRELOAD = path.join(__dirname, '..', '..', 'preload.js');
const TICK_MS = 10_000;

function init(ctx) {
  const { bus, settings, ipc } = ctx;
  const log = (m) => console.log(`[screen] ${m}`);
  const core = createScreenCore({ bus, settings, mods: () => ctx.modules, log });

  let captureWin = null;
  let previewWin = null;
  const pageWins = new Map();
  let tickTimer = null;
  let starting = null;
  let startSeq = 0;
  let sourceId = null;

  ipc.allowToRenderer('screen.observation');

  // ───── 모니터 목록 ─────
  function displays() {
    const primaryId = eScreen.getPrimaryDisplay().id;
    const raw = eScreen.getAllDisplays().map((d) => ({
      id: d.id, label: d.label || '', bounds: d.bounds, scaleFactor: d.scaleFactor,
      size: { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) },
      primary: d.id === primaryId,
    }));
    let winOrder = null;
    const w = ctx.modules.window;
    try { if (w && w.getDisplays) winOrder = w.getDisplays(); } catch { winOrder = null; }
    // 창 모듈이 없어도(3D 전환 뒤) 모니터 번호가 바뀌지 않게 같은 방식으로 Windows 번호 순서를 만든다
    if (!winOrder) winOrder = windowsOrder(raw);
    return orderDisplays(raw, winOrder);
  }

  // Windows 디스플레이 번호(\\.\DISPLAYn) 순서. 예전 캐릭터 창 모듈(window/index.js getDisplays)과 같은 규칙.
  function windowsOrder(raw) {
    try {
      const mons = require('../window/win32').monitors();
      const { sortDisplays } = require('../window/geometry');
      return sortDisplays(raw.map((d) => {
        let phys = d.bounds;
        try { if (eScreen.dipToScreenRect) phys = eScreen.dipToScreenRect(null, d.bounds); } catch { /* DIP 그대로 */ }
        const m = mons.find((x) => x.monitor.x === phys.x && x.monitor.y === phys.y);
        return { ...d, number: m ? m.number : null };
      }));
    } catch {
      return null;
    }
  }

  // desktopCapturer 소스 ↔ Electron display 매칭. display_id가 비어 있으면 순서로 대응(드묾).
  async function findSource(displayId) {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const byId = sources.find((s) => String(s.display_id) === String(displayId));
    if (byId) return byId;
    const all = eScreen.getAllDisplays();
    const idx = all.findIndex((d) => d.id === displayId);
    if (sources.length === all.length && idx >= 0) return sources[idx];
    if (sources.length === 1 && all.length === 1) return sources[0];
    return null;
  }

  function emitStatus(extra = {}) {
    bus.emitEvent('screen.status', { ...core.status(), ...extra });
  }

  // ───── 시작·중지·변경 ─────
  async function start({ displayId } = {}) {
    if (starting) await starting.catch(() => {});
    const list = displays();
    let target = list.find((d) => d.id === Number(displayId));
    if (displayId !== undefined && displayId !== null && !target) {
      return { ok: false, reason: 'display_not_found', message: '그 모니터를 찾지 못했어요.' };
    }
    if (!target) {
      const saved = settings.get('screen.displayId');
      target = list.find((d) => d.id === saved) || list.find((d) => d.primary) || list[0];
    }
    if (!target) return { ok: false, reason: 'no_display' };
    const mySeq = ++startSeq;
    starting = (async () => {
      destroyCapture();
      const src = await findSource(target.id);
      // 화면을 찾는 동안 "그만 봐"가 오면 시작하지 않는다(시작 직후 중지 경쟁).
      if (mySeq !== startSeq) return { ok: false, reason: 'cancelled', message: '화면 보기를 멈췄어요.' };
      if (!src) return { ok: false, reason: 'source_not_found', message: '이 모니터의 화면을 가져올 수 없어요.' };
      const { token } = core.begin({ displayId: target.id, label: target.name });
      sourceId = src.id;
      try { settings.set('screen.displayId', target.id); } catch { /* 설정 키 없음 */ }
      createCapture(src.id, token);
      clearInterval(tickTimer);
      tickTimer = setInterval(() => core.tick(), TICK_MS);
      emitStatus({ reason: 'started' });
      return { ok: true, displayId: target.id, label: target.name };
    })();
    try { return await starting; } finally { starting = null; }
  }

  function stop(reason = 'user') {
    startSeq++; // 진행 중인 시작을 무효화
    const was = core.end(reason);
    sourceId = null;
    clearInterval(tickTimer);
    tickTimer = null;
    destroyCapture();
    if (was) emitStatus({ reason });
    return { ok: true, wasActive: was };
  }

  async function changeDisplay({ displayId } = {}) {
    // 이전 모니터의 화면 정보와 대기 작업은 버리고 새로 시작한다
    stop('change');
    return start({ displayId });
  }

  // ───── 숨은 캡처 창 ─────
  function createCapture(srcId, token) {
    captureWin = new BrowserWindow({
      show: false, width: 320, height: 200, skipTaskbar: true, focusable: false,
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    captureWin.__role = 'screen-capture';
    captureWin.setContentProtection(true);
    const q = { sourceId: srcId, token, fps: '5', jpegMs: '1000', jpegW: '1280' };
    captureWin.loadFile(path.join(RENDERER, 'screen-capture', 'index.html'), { query: q });
    const w = captureWin;
    w.webContents.on('render-process-gone', () => {
      if (captureWin === w && core.isActive()) stop('capture_crashed');
    });
  }

  function destroyCapture() {
    const w = captureWin;
    captureWin = null;
    if (w && !w.isDestroyed()) w.destroy();
  }

  // 캡처 창 → 메인 (토큰이 현재 세션과 다르면 거절하고 중지 지시)
  ipc.handle('screen.frame', (a) => core.onFrame(a.token, a));
  ipc.handle('screen.jpeg', (a) => core.onJpeg(a.token, a));
  ipc.handle('screen.captureError', (a) => {
    if (!core.isActive() || !a || a.token !== core._internals().token) return { ok: false };
    log(`캡처 실패: ${a.message}`);
    stop('capture_error');
    bus.emitEvent('app.notice', { area: 'screen', message: `화면을 가져오지 못해 공유를 멈췄어요. (${a.message})` });
    return { ok: true };
  });

  // ───── 모니터 연결 해제·변경 ─────
  eScreen.on('display-removed', (_e, d) => {
    const st = core.status();
    if (st.active && st.displayId === d.id) {
      stop('display_removed');
      bus.emitEvent('app.notice', { area: 'screen', message: '공유하던 모니터 연결이 끊어져서 화면 함께 보기를 멈췄어요.' });
    }
  });

  // ───── 미리보기 창 ─────
  function openPreview() {
    if (previewWin && !previewWin.isDestroyed()) { previewWin.show(); previewWin.focus(); return { ok: true }; }
    previewWin = new BrowserWindow({
      width: 480, height: 320, minWidth: 240, minHeight: 160, title: '함께 보는 화면 — 미리보기',
      autoHideMenuBar: true, backgroundColor: '#111111',
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    previewWin.__role = 'screen-preview';
    previewWin.setContentProtection(true); // 미리보기 창 자체가 다시 캡처되지 않도록(Windows 10 2004+)
    previewWin.loadFile(path.join(RENDERER, 'screen-preview', 'index.html'));
    previewWin.on('closed', () => { previewWin = null; });
    return { ok: true };
  }

  // 설정 화면을 직접 열기(설정 셸이 없을 때도 쓸 수 있게)
  function openPage(name) {
    const files = { screen: ['settings', 'screen.html'], proactive: ['settings', 'proactive.html'] };
    const f = files[name];
    if (!f) return { ok: false };
    const ex = pageWins.get(name);
    if (ex && !ex.isDestroyed()) { ex.show(); ex.focus(); return { ok: true }; }
    const w = new BrowserWindow({
      width: 560, height: name === 'screen' ? 720 : 560, autoHideMenuBar: true,
      title: name === 'screen' ? '화면 함께 보기' : '먼저 말 걸기·집중 모드',
      webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: name !== 'screen' },
    });
    w.__role = `settings-${name}`;
    if (name === 'screen') w.setContentProtection(true);
    w.loadFile(path.join(RENDERER, ...f));
    w.on('closed', () => pageWins.delete(name));
    pageWins.set(name, w);
    return { ok: true };
  }

  // ───── 버스 이벤트(명령 팀·트레이 등) ─────
  bus.on('screen.start', (ev) => { start({ displayId: ev.displayId }).then((r) => { if (!r.ok) emitStatus({ reason: r.reason }); }); });
  bus.on('screen.stop', () => stop('user'));
  bus.on('screen.changeDisplay', (ev) => { changeDisplay({ displayId: ev.displayId }); });
  // llm.status: LLM 모듈 {provider, state:'ok'|'limited'|'logged_out'|'error', usage:{windowPct, weeklyPct}}
  //             conversation {error: kind}
  bus.on('llm.status', (ev) => {
    if (!ev) return;
    if (['rate_limited', 'logged_out', 'billing_risk', 'auth_mode_refused'].includes(ev.error)) core.setBlocked(ev.error);
    if (ev.usage) core.setUsage(ev.usage, ev.provider);
    if (ev.state === 'logged_out' && isScreenProvider(ev.provider)) core.setBlocked('logged_out');
    if ((ev.ok === true || ev.state === 'ok') && isScreenProvider(ev.provider)) core.clearBlocked();
  });
  function isScreenProvider(p) {
    const llm = ctx.modules.llm;
    try { return !p || !llm || !llm.routeFor || llm.routeFor('screen')[0] === p; } catch { return true; }
  }
  bus.on('llm.usage', (ev) => core.setUsage(ev));
  // 사용자 대화가 정상으로 오가면(LLM이 다시 동작) 한도 차단 해제. 재시도 루프는 없다.
  bus.on('reply.text', (ev) => { if (ev && ev.kind === 'reply') core.clearBlocked(); });
  bus.on('app.quitting', () => stop('quit'));

  // ───── 렌더러 요청 ─────
  ipc.handle('screen.displays', () => displays());
  ipc.handle('screen.status', () => ({ ...core.status(), displays: displays() }));
  ipc.handle('screen.start', (a) => start(a));
  ipc.handle('screen.stop', () => stop('user'));
  ipc.handle('screen.changeDisplay', (a) => changeDisplay(a));
  ipc.handle('screen.previewSource', () => (core.isActive() && sourceId ? { sourceId, ...core.status() } : { sourceId: null }));
  ipc.handle('screen.openPreview', () => openPreview());
  ipc.handle('screen.openPage', (a) => openPage(a.name));
  ipc.handle('screen.observations', () => core.getObservations().map((o) => ({ t: o.t, text: o.text, trigger: o.trigger })));
  ipc.handle('screen.stats', () => stats());
  ipc.handle('screen.analyzeNow', (a) => core.analyzeNow({ question: a.question }));
  ipc.handle('screen.setReactLevel', ({ value }) => { settings.set('screen.reactLevel', value); return { ok: true }; });

  function stats() {
    const s = core.stats();
    // 캡처 렌더러 프로세스 CPU(%) — 로컬 처리 비용
    try {
      if (captureWin && !captureWin.isDestroyed()) {
        const pid = captureWin.webContents.getOSProcessId();
        const m = app.getAppMetrics().find((x) => x.pid === pid);
        if (m) s.captureCpuPercent = Math.round(m.cpu.percentCPUUsage * 10) / 10;
      }
      const gpu = app.getAppMetrics().find((x) => x.type === 'GPU');
      if (gpu) s.gpuProcCpuPercent = Math.round(gpu.cpu.percentCPUUsage * 10) / 10;
      s.mainCpuPercent = Math.round(process.getCPUUsage().percentCPUUsage * 10) / 10;
    } catch { /* 무시 */ }
    return s;
  }

  return {
    start, stop, changeDisplay, displays, listDisplays: displays,
    isActive: () => core.isActive(),
    status: () => core.status(),
    getContextText: () => core.getContextText(),
    captureForQuestion: (a) => core.captureForQuestion(a || {}),
    analyzeNow: (a) => core.analyzeNow(a),
    getObservations: () => core.getObservations(),
    stats,
    openPreview, openPage,
  };
}

module.exports = { init };
