'use strict';
// 위치 상태 기계 검사(가짜 창·가짜 추적기). 실제 시간으로 걷기 때문에 속도를 높여 둔다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Placement } = require('../../app/main/window/placement');

const PRIMARY = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1392 } };
const LEFT = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } };

function setup({ displays = [LEFT, PRIMARY], start = { x: 2000, y: 1392 - 679 }, windows = {}, floorFeet = null, hidden = [] } = {}) {
  const bus = new EventEmitter();
  const events = [];
  bus.emitEvent = (type, p = {}) => { const ev = { type, ...p }; events.push(ev); bus.emit(type, ev); return ev; };
  const vals = { 'window.roam': false, 'window.hidden': false, 'window.scale': 1 };
  const settings = { get: (k) => vals[k], set: (k, v) => { vals[k] = v; bus.emitEvent('settings.changed', { key: k, value: v }); } };
  const b = { ...start, width: 400, height: 700 };
  let opacity = 1;
  const host = {
    getBounds: () => ({ ...b }),
    setPosition: (x, y) => { b.x = x; b.y = y; },
    setOpacity: (v) => { opacity = v; },
    getDisplays: () => displays,
    anchors: () => ({ feet: { x: 200, y: 679 }, seat: { x: 200, y: 434 }, leanElbow: { x: 272, y: 315 }, ...(floorFeet ? { floorFeet } : {}) }),
    isHidden: () => hidden.length > 0,
    hideReasons: () => [...hidden],
    isDragging: () => false,
  };
  const trackedSet = new Set();
  const tracker = {
    getWindow: (h) => windows[h] || null,
    listWindows: () => Object.values(windows),
    track: (h) => trackedSet.add(h),
    untrack: (h) => trackedSet.delete(h),
  };
  const p = new Placement({ host, tracker, bus, settings, speed: 6000 });
  return { p, b, bus, events, trackedSet, vals, opacity: () => opacity };
}

const poses = (events) => events.filter((e) => e.type === 'char.pose').map((e) => e.pose);

test('모서리로 걸어간다: walk → stand, 발이 바닥', async () => {
  const { p, b, events } = setup();
  const r = await p.moveTo({ corner: 'bottom-left' });
  assert.equal(r.ok, true);
  assert.equal(b.x, 0);
  assert.equal(b.y, 1392 - 679);
  const ps = poses(events);
  assert.equal(ps[0], 'walk');
  assert.equal(ps.at(-1), 'stand');
  assert.equal(events.find((e) => e.pose === 'walk').direction, 'left');
});

test('맞닿은 화면으로 걸어서 넘어간다(음수 좌표, 높이 다름)', async () => {
  const { p, b, events } = setup();
  const r = await p.goToDisplay(0); // 정렬상 0번 = 왼쪽 화면
  assert.equal(r.ok, true);
  assert.ok(b.x + 200 < 0, '발이 왼쪽 화면에 있음');
  assert.equal(b.y, 1040 - 679, '왼쪽 화면 바닥');
  assert.ok(poses(events).includes('transition'), '높이가 달라 깡충 전환');
  assert.ok(!events.some((e) => e.type === 'char.pose' && e.pose === 'walk' && e.direction === 'right'));
});

test('떨어진 화면은 사라졌다 나타난다', async () => {
  const FAR = { id: 3, bounds: { x: 3000, y: 0, width: 1920, height: 1080 }, workArea: { x: 3000, y: 0, width: 1920, height: 1080 } };
  const s = setup({ displays: [PRIMARY, FAR] });
  const r = await s.p.goToDisplay(1);
  assert.equal(r.ok, true);
  assert.ok(s.b.x + 200 >= 3000);
  assert.equal(s.b.y, 1080 - 679);
  assert.equal(s.opacity(), 1);
});

test('창 위에 앉고, 창을 따라가고, 창이 닫히면 바닥으로', async () => {
  const win = { hwnd: 7, rect: { x: 1000, y: 600, width: 800, height: 600 }, minimized: false };
  const s = setup({ windows: { 7: win } });
  const r = await s.p.sitOn(7);
  assert.equal(r.ok, true, r.message);
  assert.equal(s.p.state.pose, 'sit');
  assert.equal(s.b.y, 600 - 434);
  const seatX = s.b.x + 200;
  assert.ok(seatX >= 1000 && seatX <= 1800);
  assert.ok(s.trackedSet.has(7));
  // 창 이동 → 따라감
  s.bus.emitEvent('window.targetChanged', { hwnd: 7, state: 'moved', rect: { x: 1100, y: 500, width: 800, height: 600 } });
  assert.equal(s.b.y, 500 - 434);
  assert.equal(s.b.x + 200 - seatX, 100);
  // 닫힘 → 바닥
  s.bus.emitEvent('window.targetChanged', { hwnd: 7, state: 'closed', rect: null });
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(s.p.state.pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
  assert.ok(!s.trackedSet.has(7));
  assert.ok(s.events.some((e) => e.type === 'window.placementLost'));
});

test('창이 화면 밖으로 나가면 내려온다', async () => {
  const win = { hwnd: 8, rect: { x: 1000, y: 600, width: 800, height: 600 }, minimized: false };
  const s = setup({ windows: { 8: win } });
  await s.p.sitOn(8);
  s.bus.emitEvent('window.targetChanged', { hwnd: 8, state: 'moved', rect: { x: 1000, y: 1500, width: 800, height: 600 } });
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(s.p.state.pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
});

test('최대화 창(위쪽 자리 없음)에는 앉지 않는다', async () => {
  const s = setup({ windows: { 9: { hwnd: 9, rect: { x: 0, y: 0, width: 2560, height: 1392 }, minimized: false } } });
  const r = await s.p.sitOn(9);
  assert.equal(r.ok, false);
  assert.equal(s.p.state.pose, 'stand');
});

test('창 옆에 기대기: 팔꿈치가 창 가장자리', async () => {
  const s = setup({ windows: { 5: { hwnd: 5, rect: { x: 1200, y: 300, width: 600, height: 800 }, minimized: false } } });
  const r = await s.p.leanOn(5, 'left');
  assert.equal(r.ok, true, r.message);
  assert.equal(s.b.x + 272, 1200);
  const lean = s.events.find((e) => e.type === 'char.pose' && e.pose === 'lean');
  assert.equal(lean.side, 'left');
  const r2 = await s.p.leanOn(5, 'right');
  assert.equal(r2.ok, true);
  assert.equal(s.b.x + (400 - 272), 1800);
});

test('새 명령이 이전 걷기를 취소한다', async () => {
  const s = setup();
  s.p.speed = 200;
  const first = s.p.moveTo({ corner: 'bottom-left' });
  await new Promise((res) => setTimeout(res, 50));
  const second = await s.p.moveTo({ corner: 'bottom-right' });
  const r1 = await first;
  assert.equal(second.ok, true);
  assert.equal(r1.cancelled, true); // 첫 명령은 멈추지 않고 '취소됨'으로 끝난다
  assert.equal(s.b.x, 2560 - 400);
});

test('비켜 서기: 창이 많은 쪽 반대', async () => {
  const s = setup({ start: { x: 1000, y: 713 }, windows: { 1: { hwnd: 1, rect: { x: 1300, y: 0, width: 1200, height: 1300 } } } });
  const r = await s.p.stepAside();
  assert.equal(r.message, '왼쪽으로 비켰어요');
  assert.equal(s.b.x, 0);
});

test('작업 표시줄 없는 화면 바닥에 서 있으면 화면 안으로 본다(회귀)', () => {
  // 왼쪽 화면 작업 영역 = 화면 전체(1080). 발이 정확히 y=1080 경계에 닿는다.
  const LEFT_FULL = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
  const s = setup({ displays: [LEFT_FULL, PRIMARY], start: { x: -820, y: 1080 - 679 } });
  assert.equal(s.p.ensureVisible(), false);
  assert.deepEqual([s.b.x, s.b.y], [-820, 401]);
});

test('화면 밖이면 기본 화면 오른쪽 아래로', () => {
  const s = setup({ start: { x: -5000, y: 3000 } });
  assert.equal(s.p.ensureVisible(), true);
  assert.deepEqual([s.b.x, s.b.y], [2160, 1392 - 679]); // 발이 바닥에
});

test('크기 설정은 범위로 제한', () => {
  const s = setup();
  s.p.setScale(10);
  assert.equal(s.vals['window.scale'], 3);
  s.p.setScale(0.1);
  assert.equal(s.vals['window.scale'], 0.3);
});

// ───── 바닥 앉기(PM-A D6) ─────
test('바닥 앉기: 발끝(floorFeet)이 작업 영역 바닥에 닿고, 서 있는 발은 바닥 아래', async () => {
  const s = setup({ floorFeet: { x: 200, y: 545 } });
  const r = await s.p.sitFloor();
  assert.equal(r.ok, true);
  assert.equal(s.b.y, 1392 - 545, '바닥 앉기 발끝이 바닥선');
  assert.ok(s.b.y + 679 > 1392, '선 자세 발 기준점은 바닥 아래로 내려감');
  assert.equal(s.p.getState().pose, 'sitFloor');
  const ps = s.events.filter((e) => e.type === 'char.pose');
  assert.deepEqual(ps.find((e) => e.pose === 'transition'), { type: 'char.pose', pose: 'transition', from: 'stand', to: 'sitFloor', durationMs: 420 });
  assert.equal(ps.at(-1).pose, 'sitFloor');
  // 렌더러 기준점이 없으면 엉덩이~발 사이로 어림한다
  const s2 = setup();
  await s2.p.sitFloor();
  assert.equal(s2.b.y, 1392 - Math.round(434 + (679 - 434) * 0.45));
});

test('바닥에 앉은 채 걸으라고 하면 먼저 일어선 뒤 걷는다', async () => {
  const s = setup({ floorFeet: { x: 200, y: 545 } });
  await s.p.sitFloor();
  s.events.length = 0;
  const r = await s.p.moveTo({ corner: 'bottom-left' });
  assert.equal(r.ok, true);
  assert.deepEqual([s.b.x, s.b.y], [0, 1392 - 679], '선 자세로 바닥에');
  const ps = s.events.filter((e) => e.type === 'char.pose');
  assert.equal(ps[0].pose, 'transition');
  assert.equal(ps[0].from, 'sitFloor');
  assert.equal(ps[0].to, 'stand');
  const iWalk = ps.findIndex((e) => e.pose === 'walk');
  assert.ok(iWalk > 0, '일어선 다음 걷기');
  assert.equal(ps.at(-1).pose, 'stand');
});

test('바닥 앉기 중 "거기 있어"(stopRoam)는 계속 앉아 있고, 끌면 선다', async () => {
  const s = setup({ floorFeet: { x: 200, y: 545 } });
  await s.p.sitFloor();
  s.p.stopRoam();
  assert.equal(s.p.getState().pose, 'sitFloor');
  assert.equal(s.b.y, 1392 - 545);
  s.p.onUserDrag();
  assert.equal(s.p.getState().pose, 'stand');
});

test('바닥 앉기에서 일어서기(standUp)와 창 위에서 바닥 앉기로', async () => {
  const win = { hwnd: 9, rect: { x: 1700, y: 700, width: 800, height: 500 }, minimized: false };
  const s = setup({ floorFeet: { x: 200, y: 545 }, windows: { 9: win } });
  await s.p.sitFloor();
  const up = await s.p.standUp();
  assert.equal(up.ok, true);
  assert.equal(s.b.y, 1392 - 679);
  assert.equal(s.p.getState().pose, 'stand');
  await s.p.sitOn(9);
  assert.equal(s.p.getState().pose, 'sit');
  await s.p.sitFloor();
  assert.equal(s.p.getState().pose, 'sitFloor');
  assert.equal(s.p.getState().target, null, '창 추적은 끊는다');
  assert.equal(s.trackedSet.size, 0);
  assert.equal(s.b.y, 1392 - 545);
});

test('바닥 앉기 중 화면 확인: 바닥 화면 안으로 보고, 작업 영역이 바뀌면 다시 맞춘다', async () => {
  const work = { x: 0, y: 0, width: 2560, height: 1392 };
  const D = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: work };
  const s = setup({ displays: [D], floorFeet: { x: 200, y: 545 } });
  await s.p.sitFloor();
  assert.equal(s.p.ensureVisible(), false);
  work.height = 1440; // 작업 표시줄 자동 숨김 등
  assert.equal(s.p.ensureVisible(), false);
  assert.equal(s.b.y, 1440 - 545);
});

test('show(): 사용자 숨김을 풀어도 전체화면이면 이유를 돌려준다', () => {
  const s = setup({ hidden: ['fullscreen'] });
  s.vals['window.hidden'] = true;
  const r = s.p.show();
  assert.equal(s.vals['window.hidden'], false);
  assert.deepEqual(r.stillHidden, ['fullscreen']);
  const s2 = setup({ hidden: ['user'] });
  assert.equal(s2.p.show().stillHidden, undefined);
});

// ───── 2026-11-11 입회 검증: 앉은 창 최소화했는데 안 내려옴 ─────
test('앉은 뒤 같은 창에 다시 앉기 → 그대로(추적 유지), 앉을 수 없는 창 거절 → 추적 유지, 그 뒤 최소화하면 바닥으로', async () => {
  const win = { hwnd: 9, rect: { x: 1700, y: 700, width: 800, height: 500 }, minimized: false };
  const maxed = { hwnd: 4, rect: { x: 0, y: 0, width: 2560, height: 1392 }, minimized: false }; // 위 공간 없음
  const s = setup({ windows: { 9: win, 4: maxed } });
  assert.equal((await s.p.sitOn(9)).ok, true);
  const y0 = s.b.y;
  const again = await s.p.sitOn(9);
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.ok(s.trackedSet.has(9));
  const r = await s.p.sitOn(4);
  assert.equal(r.ok, false);
  assert.equal(s.p.getState().pose, 'sit');
  assert.equal(s.p.getState().target, 9);
  assert.ok(s.trackedSet.has(9), '거절해도 추적을 끊지 않음');
  assert.equal(s.b.y, y0);
  // 실제 추적기가 내는 최소화 이벤트
  s.bus.emitEvent('window.targetChanged', { hwnd: 9, rect: null, state: 'minimized' });
  await new Promise((res) => setTimeout(res, 600));
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679, '작업 영역 바닥');
  assert.ok(s.events.some((e) => e.type === 'window.placementLost'));
});

test('앉아 있는데 대상 추적이 끊긴 채 명령이 끝나면 공중에 남지 않고 내려온다', async () => {
  const win = { hwnd: 9, rect: { x: 1700, y: 700, width: 800, height: 500 }, minimized: false };
  const s = setup({ windows: { 9: win } });
  await s.p.sitOn(9);
  delete s.p.tracker; // 아래에서 쓰지 않음
  s.p.tracker = { getWindow: () => null, listWindows: () => [], track() {}, untrack() {} };
  const r = await s.p.leanOn(9); // 창을 못 찾음 → 실패, _run이 대상 연결을 끊음
  assert.equal(r.ok, false);
  await new Promise((res) => setTimeout(res, 600));
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
});

test('이미 바닥에 앉아 있으면 sitFloor는 그대로', async () => {
  const s = setup({ floorFeet: { x: 200, y: 545 } });
  await s.p.sitFloor();
  const n = s.events.length;
  const r = await s.p.sitFloor();
  assert.equal(r.already, true);
  assert.equal(s.events.length, n);
});

// ───── 재검증 03(창·자세·이동) F2·F3·F5·F6 ─────
const posesOf = (events) => events.filter((e) => e.type === 'char.pose').map((e) => e.pose);

test('F2: 기댄 창이 닫히면 이미 바닥 높이여도 char.pose stand를 내고 서기 자세로', async () => {
  const win = { hwnd: 9, rect: { x: 2200, y: 300, width: 300, height: 1000 }, minimized: false };
  const s = setup({ windows: { 9: win } });
  const r = await s.p.leanOn(9, 'left');
  assert.equal(r.ok, true, r.message);
  assert.equal(s.p.getState().pose, 'lean');
  s.events.length = 0;
  s.bus.emitEvent('window.targetChanged', { hwnd: 9, rect: null, state: 'closed' });
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(posesOf(s.events).includes('stand'), `char.pose: ${posesOf(s.events)}`);
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
  assert.ok(s.events.some((e) => e.type === 'window.placementLost' && /닫혔/.test(e.reason)));
});

test('F4: standUp — 기대기·바닥 앉기·창 위 앉기에서 모두 서기 자세 알림', async () => {
  const win = { hwnd: 9, rect: { x: 2200, y: 300, width: 300, height: 1000 }, minimized: false };
  const s = setup({ windows: { 9: win }, floorFeet: { x: 200, y: 545 } });
  await s.p.leanOn(9, 'left');
  s.events.length = 0;
  assert.equal((await s.p.standUp()).ok, true);
  assert.deepEqual(posesOf(s.events).slice(-1), ['stand']);
  assert.equal(s.trackedSet.size, 0);
  await s.p.sitFloor();
  await s.p.standUp();
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
  assert.equal((await s.p.standUp()).message, '이미 서 있어요');
});

test('F3: 앉으러 가는 중(깡충 전)에 창이 최소화되면 앉지 않고 바닥으로, 추적도 해제', async () => {
  const win = { hwnd: 9, rect: { x: 1700, y: 700, width: 800, height: 500 }, minimized: false };
  const s = setup({ windows: { 9: win } });
  s.p.speed = 300; // 걷는 시간을 만들어 그 사이 최소화
  const go = s.p.sitOn(9);
  await new Promise((res) => setTimeout(res, 60));
  assert.ok(s.trackedSet.has(9), '다가가는 동안 추적');
  win.minimized = true; win.rect = null;
  s.bus.emitEvent('window.targetChanged', { hwnd: 9, rect: null, state: 'minimized' });
  const r = await go;
  assert.equal(r.ok, false);
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
  assert.equal(s.trackedSet.has(9), false);
});

test('F3: 깡충 직후 도착 확인 — 창이 그새 최소화됐으면(이벤트 없이) 내려온다', async () => {
  const win = { hwnd: 9, rect: { x: 1800, y: 700, width: 800, height: 500 }, minimized: false };
  const s = setup({ windows: { 9: win } });
  const origHop = s.p._hop.bind(s.p);
  s.p._hop = async (tk, y, from, to, x) => { const r = await origHop(tk, y, from, to, x); if (to === 'sit') { win.minimized = true; win.rect = null; } return r; };
  const r = await s.p.sitOn(9);
  assert.equal(r.ok, false);
  assert.equal(s.p.getState().pose, 'stand');
  assert.equal(s.b.y, 1392 - 679);
  assert.equal(s.trackedSet.has(9), false);
});

test('F5: 높이 떠 있는 창(y 80~473)에는 허공에 기대지 않는다', async () => {
  const high = { hwnd: 5, rect: { x: 1500, y: 80, width: 700, height: 393 }, minimized: false };
  const s = setup({ windows: { 5: high } });
  const r = await s.p.leanOn(5);
  assert.equal(r.ok, false);
  assert.match(r.message, /기댈 자리가 없어요/);
  assert.equal(s.p.getState().pose, 'stand');
});

test('F6: 위 모서리로 간 뒤 발 아래가 비면 잠시 뒤 바닥으로, 아래 창 위 가장자리가 보이면 거기 걸터앉기', async () => {
  const s = setup();
  await s.p.moveTo({ corner: 'top-right' });
  assert.equal(s.p.isMidAir(), true, '위 모서리 = 공중');
  await new Promise((res) => setTimeout(res, 1500));
  assert.equal(s.p.isMidAir(), false);
  assert.equal(s.b.y, 1392 - 679);
  assert.equal(s.p.getState().pose, 'stand');
  // 발 아래 창이 있으면 그 창 위에 앉는다(가려진 창은 제외)
  const ledge = { hwnd: 7, z: 1, rect: { x: 1900, y: 900, width: 600, height: 300 }, minimized: false };
  const s2 = setup({ windows: { 7: ledge }, start: { x: 2000, y: 100 } });
  s2.p._settleBelow();
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(s2.p.getState().pose, 'sit');
  assert.equal(s2.p.getState().target, 7);
  const cover = { hwnd: 3, z: 0, maximized: true, rect: { x: 0, y: 0, width: 2560, height: 1392 }, minimized: false };
  const s3 = setup({ windows: { 3: cover, 7: { ...ledge } }, start: { x: 2000, y: 100 } });
  s3.p._settleBelow();
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(s3.p.getState().pose, 'stand', '최대화 창에 가려진 창에는 내려앉지 않음');
  assert.equal(s3.b.y, 1392 - 679);
});

test('R2-1: 다가가는 중 창 최소화 → sitOn 결과는 lost(다른 동작으로 바뀜이 아님)', async () => {
  const win = { hwnd: 9, rect: { x: 1700, y: 700, width: 800, height: 500 }, minimized: false };
  const s = setup({ windows: { 9: win } });
  s.p.speed = 300;
  const go = s.p.sitOn(9);
  await new Promise((res) => setTimeout(res, 60));
  win.minimized = true; win.rect = null;
  s.bus.emitEvent('window.targetChanged', { hwnd: 9, rect: null, state: 'minimized' });
  const r = await go;
  assert.equal(r.lost, true);
  assert.equal(r.message, '창이 내려갔어요');
  // 새 명령이 이어받으면 cancelled
  const win2 = { hwnd: 7, rect: { x: 300, y: 700, width: 800, height: 500 }, minimized: false };
  const s2 = setup({ windows: { 7: win2 } });
  s2.p.speed = 300;
  const go2 = s2.p.sitOn(7);
  await new Promise((res) => setTimeout(res, 60));
  s2.p.moveTo({ corner: 'bottom-right' });
  const r2 = await go2;
  assert.equal(r2.cancelled, true);
  assert.equal(r2.lost, undefined);
});
