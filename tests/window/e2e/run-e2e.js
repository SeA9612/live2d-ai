'use strict';
// 3팀 실제 실행 검사. 앱을 L2D_WINDOW_TEST=이 파일 로 띄우면 app.ready 뒤 실행된다.
// 결과는 L2D_E2E_OUT 폴더(results.json, 화면 캡처 png)에 남긴다.
// 대상 창은 메모장 대신 PowerShell WinForms 창을 쓴다(사용자 메모장 탭/세션을 건드리지 않기 위해).
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { app, nativeImage } = require('electron');
const koffi = require('koffi');
const w32 = require('../../../app/main/window/win32');

const u32 = koffi.load('user32.dll');
const SetCursorPos = u32.func('bool __stdcall SetCursorPos(int x, int y)');
const mouse_event = u32.func('void __stdcall mouse_event(uint32 f, int dx, int dy, int data, uintptr extra)');
const GetSystemMetrics = u32.func('int __stdcall GetSystemMetrics(int i)');
const SetWindowPos = u32.func('bool __stdcall SetWindowPos(intptr h, intptr after, int x, int y, int cx, int cy, uint32 f)');
const PostMessageW = u32.func('bool __stdcall PostMessageW(intptr h, uint32 msg, uintptr w, intptr l)');
const SetWindowLongPtrW = u32.func('intptr __stdcall SetWindowLongPtrW(intptr h, int i, intptr v)');
const GetWindowLongPtrW = u32.func('intptr __stdcall GetWindowLongPtrW(intptr h, int i)');

// 합성 클릭은 보조 모니터 안에서만(기본 모니터의 사용자 프로그램을 건드리지 않기 위해)
let SAFE = null;
function guard(x, y) {
  if (!SAFE || x < SAFE.x || x >= SAFE.x + SAFE.width || y < SAFE.y || y >= SAFE.y + SAFE.height) {
    throw new Error(`안전 영역 밖 입력 거부: ${x},${y}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 실제 입력(저수준 훅이 보도록 mouse_event 사용)
function moveTo(x, y) {
  guard(x, y);
  const vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
  SetCursorPos(x, y);
  const nx = Math.round(((x - vx) * 65535) / (vw - 1));
  const ny = Math.round(((y - vy) * 65535) / (vh - 1));
  mouse_event(0x0001 | 0x8000 | 0x4000, nx, ny, 0, 0);
}
async function click(x, y, right = false) {
  moveTo(x, y); await sleep(250);
  mouse_event(right ? 0x0008 : 0x0002, 0, 0, 0, 0); await sleep(60);
  mouse_event(right ? 0x0010 : 0x0004, 0, 0, 0, 0); await sleep(350);
}

module.exports = async function run(ctx) {
  const outDir = process.env.L2D_E2E_OUT || path.join(app.getPath('temp'), 'l2d-e2e');
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];
  const rec = (name, ok, info = {}) => {
    results.push({ name, ok: !!ok, info });
    console.log(`[e2e] ${ok ? 'OK ' : 'FAIL'} ${name} ${JSON.stringify(info)}`);
  };
  const { bus, settings } = ctx;
  const W = ctx.modules.window;
  const T = ctx.modules.tray;
  const P = W.placement;
  const win = W.getCharacterWindow();
  const ourHwnd = W.getHwnd();
  let formProc = null;
  const poseLog = [];
  bus.on('char.pose', (e) => poseLog.push(e));

  function shot(name, r) {
    console.log(`[e2e] 캡처 ${name}: visible=${win.isVisible()} hide=${JSON.stringify(W.state().hideReasons)} fg=${w32.className(w32.foreground())}`);
    const file = path.join(outDir, `${name}.png`);
    const ps = `Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap ${r.width},${r.height}; `
      + `$g=[System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${r.x},${r.y},0,0,$b.Size); $b.Save('${file}'); $g.Dispose(); $b.Dispose()`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000 });
    return file;
  }
  function bitmap(file) {
    const img = nativeImage.createFromPath(file);
    return { buf: img.toBitmap(), size: img.getSize() };
  }
  // 두 캡처의 사각 영역에서 같은 픽셀 비율
  function sameRatio(a, b, r) {
    let same = 0, n = 0;
    for (let y = r.y; y < r.y + r.height; y++) {
      for (let x = r.x; x < r.x + r.width; x++) {
        const i = (y * a.size.width + x) * 4;
        n++;
        if (Math.abs(a.buf[i] - b.buf[i]) + Math.abs(a.buf[i + 1] - b.buf[i + 1]) + Math.abs(a.buf[i + 2] - b.buf[i + 2]) < 6) same++;
      }
    }
    return same / n;
  }
  const findByTitle = (t) => w32.enumWindows().find((h) => w32.windowText(h) === t);
  const fg = () => w32.foreground();
  // 캐릭터+대상 창만 담는 좁은 영역(개인 화면 내용 최소화)
  const around = (r) => {
    const c = win.getBounds();
    const x = Math.min(c.x, r ? r.x : c.x) - 10, y = Math.max(0, Math.min(c.y, r ? r.y : c.y) - 10);
    const x2 = Math.max(c.x + c.width, r ? r.x + r.width : 0) + 10, y2 = Math.max(c.y + c.height, r ? r.y + r.height : 0) + 10;
    return { x, y, width: x2 - x, height: Math.min(1080, y2) - y };
  };

  try {
    await sleep(2500);
    const displays = W.getDisplays();
    const sec = displays.find((d) => d.bounds.x < 0) || displays[0];
    const prim = displays.find((d) => d.primary);
    SAFE = sec.bounds.x < 0 ? sec.bounds : null; // 보조 모니터가 없으면 클릭 검사 자체를 막는다
    rec('화면 목록', displays.length >= 1, displays.map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, primary: d.primary })));

    // 창 속성
    rec('창 속성', win.isVisible() && !win.isResizable() && win.__role === 'character', {
      visible: win.isVisible(), resizable: win.isResizable(), alwaysOnTop: win.isAlwaysOnTop(),
      bg: win.getBackgroundColor(), role: win.__role, hwnd: ourHwnd,
      webPrefs: win.webContents.getLastWebPreferences && (({ contextIsolation, nodeIntegration, preload }) => ({ contextIsolation, nodeIntegration, preload }))(win.webContents.getLastWebPreferences()),
    });
    rec('트레이 아이콘', T && !T.tray.isDestroyed() && T.tray.getBounds().width > 0, { bounds: T && T.tray.getBounds() });

    // 보조 화면 오른쪽 쪽으로 이동(걷기)
    P.speed = 1500;
    const gy = sec.workArea.y + sec.workArea.height - Math.round(W.anchors().feet.y);
    const startX = sec.workArea.x + 1100;
    let b = win.getBounds();
    rec('시작 위치 복원(보조 화면, 저장값)', b.x === startX && b.y === gy, { bounds: b, expect: { x: startX, y: gy } });
    if (b.x !== startX || b.y !== gy) { P.stop(); win.setBounds({ x: startX, y: gy, width: 400, height: 700 }); }
    const r0 = await P.moveTo({ displayId: sec.id, x: startX - 300 + W.anchors().feet.x });
    const r0b = await P.moveTo({ displayId: sec.id, x: startX + W.anchors().feet.x });
    b = win.getBounds();
    rec('보조 화면 안에서 걷기', r0.ok && r0b.ok && b.x === startX && b.y === gy, { r0, r0b, bounds: b, lastCancel: P.getState().lastCancel });

    // 시험 대상 창(WinForms)
    const TITLE = 'L2D-TEST-TARGET';
    const form = `Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.Form; $f.Text='${TITLE}'; `
      + `$f.BackColor=[System.Drawing.Color]::FromArgb(40,90,160); $f.StartPosition='Manual'; `
      + `$f.Location=New-Object System.Drawing.Point(${sec.bounds.x + 1000},300); $f.Size=New-Object System.Drawing.Size(700,700); `
      + `[System.Windows.Forms.Application]::Run($f)`;
    formProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', form], { stdio: 'ignore' });
    let formHwnd = 0;
    for (let i = 0; i < 40 && !formHwnd; i++) { await sleep(250); formHwnd = findByTitle(TITLE); }
    rec('대상 창 띄우기', !!formHwnd, { formHwnd });
    const setForm = (x, y, cw, ch) => SetWindowPos(formHwnd, 0, x, y, cw, ch, 0x0010 | 0x0040);
    setForm(sec.bounds.x + 1000, 300, 700, 700);
    await sleep(500);

    // 추적기 목록
    const listed = W.tracker.listWindows().find((x) => x.hwnd === formHwnd);
    rec('창 목록에 대상 창', !!listed && listed.rect && listed.rect.x <= sec.bounds.x + 1010, { listed });
    const atPt = W.tracker.windowAtPoint({ x: sec.bounds.x + 1050, y: 900 });
    rec('windowAtPoint', atPt && atPt.hwnd === formHwnd, { got: atPt && atPt.title });
    rec('우리 창은 목록에서 제외', !W.tracker.listWindows().some((x) => x.hwnd === ourHwnd));

    // 투명 확인: 캐릭터가 있을 때/없을 때 캡처 비교
    b = win.getBounds();
    const sA = shot('01-char-shown', b);
    win.hide(); await sleep(400);
    const sB = shot('02-char-hidden', b);
    win.showInactive(); await sleep(400);
    const A = bitmap(sA), B = bitmap(sB);
    const corner = sameRatio(A, B, { x: 5, y: 5, width: 80, height: 80 });
    const body = sameRatio(A, B, { x: 170, y: 250, width: 60, height: 150 });
    rec('배경 투명(모서리 동일, 몸통 다름)', corner > 0.99 && body < 0.2, { cornerSame: corner, bodySame: body, sA, sB });

    // 픽셀 단위 클릭 통과
    const bodyPt = { x: b.x + 200, y: b.y + 330 };
    const emptyPt = { x: b.x + 30, y: b.y + 120 };
    moveTo(bodyPt.x, bodyPt.y); await sleep(400);
    const hoverOn = W.state().hover;
    await click(bodyPt.x, bodyPt.y);
    const fgBody = fg();
    moveTo(emptyPt.x, emptyPt.y); await sleep(400);
    const hoverOff = W.state().hover;
    await click(emptyPt.x, emptyPt.y);
    const fgEmpty = fg();
    rec('불투명 픽셀은 클릭을 받음', hoverOn && fgBody === ourHwnd, { hoverOn, fgBody, ourHwnd });
    rec('투명 픽셀 클릭은 뒤 창으로', !hoverOff && fgEmpty === formHwnd, { hoverOff, fgEmpty, formHwnd });

    // 클릭 통과 설정 켜면 캐릭터 위도 통과
    await click(bodyPt.x, bodyPt.y); // 우리 창을 앞으로
    settings.set('window.clickThrough', true); await sleep(200);
    const labelOn = T.getMenu().getMenuItemById('clickThrough').label;
    await click(bodyPt.x, bodyPt.y);
    rec('클릭 통과 켜기: 캐릭터 위도 통과', fg() === formHwnd && labelOn === '클릭 통과 끄기', { fg: fg(), labelOn });
    settings.set('window.clickThrough', false); await sleep(200);

    // 끌어서 옮기기
    b = win.getBounds();
    moveTo(bodyPt.x, bodyPt.y); await sleep(300);
    mouse_event(0x0002, 0, 0, 0, 0); await sleep(150);
    for (let i = 1; i <= 10; i++) { moveTo(bodyPt.x - i * 20, bodyPt.y - i * 5); await sleep(40); }
    await sleep(150);
    mouse_event(0x0004, 0, 0, 0, 0); await sleep(500);
    const b2 = win.getBounds();
    rec('끌어서 옮기기', Math.abs(b2.x - (b.x - 200)) <= 3 && Math.abs(b2.y - (b.y - 50)) <= 3 && !W.state().dragging, { before: b, after: b2 });
    const savedAfterDrag = settings.get('window.bounds');
    rec('끈 뒤 위치 저장', savedAfterDrag && savedAfterDrag.x === b2.x && savedAfterDrag.y === b2.y, { savedAfterDrag });

    // 오른쪽 클릭 메뉴
    let menuShown = false;
    const menu = T.getMenu();
    menu.once('menu-will-show', () => { menuShown = true; });
    await click(b2.x + 200, b2.y + 330, true);
    await sleep(400);
    menu.closePopup(win);
    rec('캐릭터 오른쪽 클릭 → 메뉴', menuShown);
    await sleep(300);

    // Ctrl+휠 크기(렌더러 신호와 같은 경로)
    const feetBefore = { x: win.getBounds().x + W.anchors().feet.x, y: win.getBounds().y + W.anchors().feet.y };
    bus.emitEvent('ui.command', { name: 'scale', delta: 0.1, windowRole: 'character' });
    await sleep(300);
    const sb = win.getBounds();
    const feetAfter = { x: sb.x + W.anchors().feet.x, y: sb.y + W.anchors().feet.y };
    rec('크기 1.1배, 발 위치 유지', settings.get('window.scale') === 1.1 && sb.width === 440 && sb.height === 770
      && Math.abs(feetAfter.x - feetBefore.x) <= 1 && Math.abs(feetAfter.y - feetBefore.y) <= 1, { sb, feetBefore, feetAfter });
    bus.emitEvent('ui.command', { name: 'scale', delta: -0.1, windowRole: 'character' });
    await sleep(300);
    rec('크기 원래대로', win.getBounds().width === 400, { b: win.getBounds() });

    // 렌더러에서 rpc
    const rpc = await win.webContents.executeJavaScript(
      "Promise.all([window.live2dai.rpc('window.listDisplays'), window.live2dai.rpc('window.listWindows'), window.live2dai.rpc('window.state')])");
    rec('rpc 3종', rpc[0].length === displays.length && rpc[1].some((x) => x.hwnd === formHwnd) && rpc[2].placement,
      { displays: rpc[0].length, windows: rpc[1].length, pose: rpc[2].placement.pose });

    // 원위치(바닥)
    await P.moveTo({ displayId: sec.id, x: startX + W.anchors().feet.x });

    // 최대화(제목 표시줄 있음)는 모니터를 다 덮어도 전체화면이 아니다
    await click(sec.bounds.x + 1100, 320); // 대상 창을 앞으로
    PostMessageW(formHwnd, 0x0112, 0xF030 /* SC_MAXIMIZE */, 0);
    await sleep(1800);
    rec('최대화 창은 숨김 아님', win.isVisible() && !W.state().hideReasons.includes('fullscreen'),
      { fgClass: w32.className(w32.foreground()), rect: w32.windowRect(formHwnd) });
    PostMessageW(formHwnd, 0x0112, 0xF120 /* SC_RESTORE */, 0);
    await sleep(500);

    // 전체화면 자동 숨김: 제목 표시줄 없는 창이 보조 모니터를 다 덮고 앞에 오면
    const oldStyle = Number(GetWindowLongPtrW(formHwnd, -16));
    SetWindowLongPtrW(formHwnd, -16, (oldStyle & ~0x00C40000) >>> 0); // WS_CAPTION|WS_THICKFRAME 제거
    SetWindowPos(formHwnd, 0, sec.bounds.x, sec.bounds.y, sec.bounds.width, sec.bounds.height, 0x0020 | 0x0040);
    await sleep(300);
    await click(sec.bounds.x + 60, sec.bounds.y + 200);
    await sleep(1800);
    const hiddenFs = !win.isVisible() && W.state().hideReasons.includes('fullscreen');
    // 전체화면 숨김 끄기 → 다시 보임
    settings.set('window.fullscreenHide', false);
    await sleep(300);
    const shownWhenOff = win.isVisible();
    settings.set('window.fullscreenHide', true);
    await sleep(1800);
    const hiddenAgain = !win.isVisible();
    SetWindowLongPtrW(formHwnd, -16, oldStyle);
    SetWindowPos(formHwnd, 0, sec.bounds.x + 300, 500, 700, 400, 0x0020 | 0x0040);
    await sleep(1800);
    rec('전체화면 숨김/복귀', hiddenFs && hiddenAgain && win.isVisible(), { hiddenFs, hiddenAgain, visibleAfter: win.isVisible() });
    rec('전체화면 숨김 끔 → 계속 보임', shownWhenOff);

    // 뒤로 보내기
    settings.set('window.alwaysOnTop', false);
    await sleep(200);
    const sentOk = W.sendToBack();
    await sleep(300);
    const z = w32.enumWindows();
    rec('뒤로 보내기(HWND_BOTTOM)', sentOk.ok && !win.isAlwaysOnTop() && z.indexOf(ourHwnd) > z.indexOf(formHwnd),
      { zOur: z.indexOf(ourHwnd), zForm: z.indexOf(formHwnd), total: z.length, menuEnabled: T.getMenu().getMenuItemById('sendToBack').enabled });
    settings.set('window.alwaysOnTop', true);
    await sleep(200);

    // 창 위에 앉기
    P.speed = 600;
    poseLog.length = 0;
    const rs = await P.sitOn(formHwnd);
    const fr = W.tracker.getWindow(formHwnd).rect;
    b = win.getBounds();
    const seat = W.anchors().seat;
    rec('창 위에 앉기', rs.ok && P.state.pose === 'sit' && win.isVisible() && Math.abs(b.y + seat.y - fr.y) <= 1
      && b.x + seat.x >= fr.x && b.x + seat.x <= fr.x + fr.width,
      { rs, formRect: fr, bounds: b, poses: poseLog.map((p) => p.pose) });
    shot('03-sit', around(fr));

    // 창 움직이면 따라가기
    const before = win.getBounds();
    setForm(sec.bounds.x + 600, 450, 700, 400);
    await sleep(600);
    const after = win.getBounds();
    rec('창 따라가기', after.x - before.x === 300 && after.y - before.y === -50, { before, after });
    shot('04-follow', around(W.tracker.getWindow(formHwnd).rect));

    // 최소화 → 바닥으로
    PostMessageW(formHwnd, 0x0112 /* WM_SYSCOMMAND */, 0xF020 /* SC_MINIMIZE */, 0);
    await sleep(1200);
    b = win.getBounds();
    rec('대상 창 최소화 → 바닥으로', P.state.pose === 'stand' && b.y === gy && win.isVisible(), { pose: P.state.pose, bounds: b, gy });
    PostMessageW(formHwnd, 0x0112, 0xF120 /* SC_RESTORE */, 0);
    await sleep(800);

    // 다시 앉고 창 닫기 → 바닥으로
    const rs2 = await P.sitOn(formHwnd);
    PostMessageW(formHwnd, 0x0010 /* WM_CLOSE */, 0, 0);
    await sleep(1500);
    b = win.getBounds();
    rec('대상 창 닫힘 → 바닥으로', rs2.ok && P.state.pose === 'stand' && b.y === gy && win.isVisible() && !findByTitle(TITLE),
      { rs2, pose: P.state.pose, bounds: b });
    shot('05-after-close', around(null));

    // 화면 넘어 걷기(보조 → 기본 → 보조)
    if (prim && prim.id !== sec.id) {
      poseLog.length = 0;
      P.speed = 1200;
      const iPrim = displays.indexOf(prim), iSec = displays.indexOf(sec);
      const t0 = Date.now();
      const rg = await P.goToDisplay(iPrim);
      const bp = win.getBounds();
      const gyP = prim.workArea.y + prim.workArea.height - Math.round(W.anchors().feet.y);
      const walkedRight = poseLog.some((p) => p.pose === 'walk' && p.direction === 'right');
      const hopped = poseLog.some((p) => p.pose === 'transition');
      rec('기본 화면으로 걸어서 넘어가기', rg.ok && bp.x + 200 >= prim.bounds.x && bp.y === gyP && walkedRight && hopped,
        { rg, bp, gyP, ms: Date.now() - t0, poses: poseLog.map((p) => p.pose + (p.direction ? ':' + p.direction : '')) });
      await P.goToDisplay(iSec);
      const bs = win.getBounds();
      rec('보조 화면으로 돌아오기', bs.x + 200 < 0 && bs.y === gy, { bs });
    }

    // 돌아다니기 한 번
    poseLog.length = 0;
    settings.set('window.roam', true);
    P.speed = 1500;
    await P._roamOnce();
    rec('자동 돌아다니기 1회', poseLog.some((p) => p.pose === 'walk') && P.state.pose === 'stand', { poses: poseLog.map((p) => p.pose) });
    settings.set('window.roam', false);
    await P.goToDisplay(displays.indexOf(sec));

    // 숨기기/다시 나오기
    settings.set('window.hidden', true); await sleep(200);
    const hid = !win.isVisible() && T.getMenu().getMenuItemById('hidden').label === '다시 나오기';
    settings.set('window.hidden', false); await sleep(200);
    rec('숨기기/다시 나오기', hid && win.isVisible());

    // 저장
    P.stop();
    await sleep(900);
    const fb = win.getBounds();
    const sv = settings.get('window.bounds');
    rec('위치 저장', sv && sv.x === fb.x && sv.y === fb.y && sv.displayId === sec.id, { sv, fb });
  } catch (err) {
    rec('예외', false, { message: err.message, stack: err.stack });
  } finally {
    try { if (formProc && !formProc.killed) formProc.kill(); } catch { /* 무시 */ }
    fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`[e2e] 끝: ${results.filter((r) => r.ok).length}/${results.length} 통과`);
    setTimeout(() => app.quit(), 300);
  }
};
