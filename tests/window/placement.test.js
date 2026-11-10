'use strict';
// 위치 상태 기계 검사(가짜 창·가짜 추적기). 실제 시간으로 걷기 때문에 속도를 높여 둔다.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Placement } = require('../../app/main/window/placement');

const PRIMARY = { id: 1, primary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1392 } };
const LEFT = { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } };

function setup({ displays = [LEFT, PRIMARY], start = { x: 2000, y: 1392 - 679 }, windows = {} } = {}) {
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
    anchors: () => ({ feet: { x: 200, y: 679 }, seat: { x: 200, y: 434 }, leanElbow: { x: 272, y: 315 } }),
    isHidden: () => false,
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
