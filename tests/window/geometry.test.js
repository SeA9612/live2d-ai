'use strict';
// 3팀 순수 좌표 계산 검사
const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../../app/main/window/geometry');

// 실제 환경과 같은 배치: 기본 2560x1440(0,0), 보조 1920x1080(-1920,0)
const PRIMARY = { id: 1, primary: true, scaleFactor: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 0, width: 2560, height: 1392 } };
const LEFT = { id: 2, primary: false, scaleFactor: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } };
const FAR = { id: 3, primary: false, scaleFactor: 1, bounds: { x: 3000, y: 0, width: 1920, height: 1080 }, workArea: { x: 3000, y: 0, width: 1920, height: 1080 } };
const DISPLAYS = [PRIMARY, LEFT];
const SIZE = { width: 400, height: 700 };

test('정렬(재검증 F7): Windows 디스플레이 번호 순, 모르면 주 모니터 먼저 → 왼쪽부터', () => {
  assert.deepEqual(geo.sortDisplays(DISPLAYS).map((d) => d.id), [1, 2]);
  assert.deepEqual(geo.sortDisplays([FAR, LEFT, PRIMARY]).map((d) => d.id), [1, 2, 3]);
  // \.\DISPLAYn 번호를 알면 그대로(주 모니터가 2번인 PC도 Windows 설정과 같게)
  assert.deepEqual(geo.sortDisplays([{ ...PRIMARY, number: 2 }, { ...LEFT, number: 1 }]).map((d) => d.id), [2, 1]);
  // 일부만 알면 쓰지 않음
  assert.deepEqual(geo.sortDisplays([{ ...PRIMARY, number: 2 }, LEFT]).map((d) => d.id), [1, 2]);
  assert.equal(geo.displayLabel(geo.sortDisplays(DISPLAYS), 0), '1번 모니터(주 모니터)');
  assert.equal(geo.displayLabel(geo.sortDisplays(DISPLAYS), 1), '2번 모니터');
});

test('가림 판정(재검증 F1): 앞 창이 위 가장자리를 덮으면 보이지 않음', () => {
  const max = { hwnd: 1, z: 0, rect: { x: 0, y: 0, width: 2560, height: 1392 } };
  const hidden = { hwnd: 2, z: 1, rect: { x: 800, y: 420, width: 900, height: 900 } };
  const small = { hwnd: 3, z: 0, rect: { x: 1150, y: 300, width: 100, height: 300 } };
  assert.equal(geo.topEdgeVisible([max, hidden], hidden, 1170, 1230), false);
  assert.equal(geo.topEdgeVisible([hidden], hidden, 1170, 1230), true);
  assert.equal(geo.topEdgeVisible([small, hidden], hidden, 1170, 1230), false, '가운데가 가려짐');
  assert.equal(geo.topEdgeVisible([small, hidden], hidden, 1300, 1360), true);
  assert.equal(geo.occludedAt([max, hidden], max, { x: 5, y: 5 }), false, '맨 앞 창은 안 가려짐');
});

test('음수 좌표 화면에서 점 찾기', () => {
  assert.equal(geo.displayAt(DISPLAYS, { x: -10, y: 500 }).id, 2);
  assert.equal(geo.displayAt(DISPLAYS, { x: 0, y: 500 }).id, 1);
  assert.equal(geo.displayAt(DISPLAYS, { x: -100, y: 1200 }), null); // 보조 화면 아래 빈 곳
  assert.equal(geo.nearestDisplay(DISPLAYS, { x: -100, y: 1200 }).id, 1); // 기본 화면 모서리가 더 가깝다
  assert.equal(geo.nearestDisplay(DISPLAYS, { x: -900, y: 1200 }).id, 2);
});

test('좌우 인접 판정과 경로', () => {
  assert.deepEqual(geo.sharedEdge(PRIMARY, LEFT), { x: 0, yMin: 0, yMax: 1080, dir: 'left' });
  assert.deepEqual(geo.sharedEdge(LEFT, PRIMARY), { x: 0, yMin: 0, yMax: 1080, dir: 'right' });
  assert.equal(geo.sharedEdge(PRIMARY, FAR), null);
  assert.deepEqual(geo.findDisplayPath(DISPLAYS, 1, 2), [1, 2]);
  assert.deepEqual(geo.findDisplayPath([...DISPLAYS, FAR], 2, 3), null);
  const MID = { id: 4, bounds: { x: 2560, y: 200, width: 440, height: 800 }, workArea: { x: 2560, y: 200, width: 440, height: 800 } };
  assert.deepEqual(geo.findDisplayPath([...DISPLAYS, FAR, MID], 2, 3), [2, 1, 4, 3]);
});

test('세로로 겹치지 않으면 인접 아님', () => {
  const below = { id: 5, bounds: { x: 2560, y: 1440, width: 100, height: 100 } };
  assert.equal(geo.sharedEdge(PRIMARY, below), null);
});

test('복원: 정상 위치 유지', () => {
  const r = geo.restorePosition({ x: -800, y: 340, displayId: 2 }, DISPLAYS, SIZE);
  assert.deepEqual(r, { x: -800, y: 340, displayId: 2, recovered: false });
});

test('복원: 사라진 화면이면 기본 화면 오른쪽 아래', () => {
  const r = geo.restorePosition({ x: 5000, y: 100, displayId: 99 }, DISPLAYS, SIZE);
  assert.deepEqual(r, { x: 2160, y: 692, displayId: 1, recovered: true });
});

test('복원: 화면 밖(보조 화면 아래 빈 곳)이면 복구', () => {
  const r = geo.restorePosition({ x: -1000, y: 1100, displayId: 2 }, DISPLAYS, SIZE);
  assert.equal(r.recovered, true);
  assert.equal(r.displayId, 1);
});

test('복원: 저장값 없음/깨짐', () => {
  assert.equal(geo.restorePosition(null, DISPLAYS, SIZE).recovered, true);
  assert.equal(geo.restorePosition({ x: 'a' }, DISPLAYS, SIZE).recovered, true);
});

test('모서리 위치와 바닥 y', () => {
  assert.deepEqual(geo.cornerWindowPos(LEFT.workArea, SIZE, 'bottom-left'), { x: -1920, y: 340 });
  assert.deepEqual(geo.cornerWindowPos(PRIMARY.workArea, SIZE, 'bottom-center'), { x: 1080, y: 692 });
  assert.deepEqual(geo.cornerWindowPos(PRIMARY.workArea, SIZE, 'top-right'), { x: 2160, y: 0 });
  assert.equal(geo.groundWindowY(LEFT.workArea, 679), 1040 - 679);
});

test('전체화면 판정', () => {
  const mon = { x: 0, y: 0, width: 2560, height: 1440 };
  assert.equal(geo.coversMonitor({ x: 0, y: 0, width: 2560, height: 1440 }, mon), true);
  assert.equal(geo.coversMonitor({ x: -8, y: -8, width: 2576, height: 1456 }, mon), true); // 최대화 테두리 포함
  assert.equal(geo.coversMonitor({ x: 0, y: 0, width: 2560, height: 1392 }, mon), false);  // 작업 표시줄 보임
  assert.equal(geo.coversMonitor(null, mon), false);
});

test('전체화면 vs 최대화(작업 표시줄 없는 모니터)', () => {
  const mon = { x: -1920, y: 0, width: 1920, height: 1080 };
  // 실제 측정값: 최대화된 브라우저(제목 표시줄 있음, zoomed) → 전체화면 아님
  assert.equal(geo.isFullscreenWindow({ rect: { x: -1928, y: -8, width: 1936, height: 1096 }, monitor: mon, style: 0x17cf0000, zoomed: true }), false);
  // 제목 표시줄 있는 창을 모니터 크기로 늘린 경우도 아님
  assert.equal(geo.isFullscreenWindow({ rect: mon, monitor: mon, style: 0x16cf0000, zoomed: false }), false);
  // 실제 측정값: 전체화면 게임(WS_POPUP류, 0x14000000) → 전체화면
  assert.equal(geo.isFullscreenWindow({ rect: { x: 0, y: 0, width: 2560, height: 1440 }, monitor: { x: 0, y: 0, width: 2560, height: 1440 }, style: 0x14000000 }), true);
});

test('물리 ↔ DIP 변환(혼합 배율)', () => {
  // 기본 150%: DIP (0,0,1707,960) ↔ 물리 (0,0,2560,1440). 왼쪽 100%: 그대로.
  const maps = [
    { dip: { x: 0, y: 0, width: 1707, height: 960 }, phys: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5 },
    { dip: { x: -1920, y: 0, width: 1920, height: 1080 }, phys: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ];
  assert.deepEqual(geo.physToDipRect(maps, { x: 300, y: 150, width: 600, height: 300 }), { x: 200, y: 100, width: 400, height: 200 });
  assert.deepEqual(geo.dipToPhysRect(maps, { x: 200, y: 100, width: 400, height: 200 }), { x: 300, y: 150, width: 600, height: 300 });
  assert.deepEqual(geo.physToDipRect(maps, { x: -1000, y: 10, width: 50, height: 50 }), { x: -1000, y: 10, width: 50, height: 50 });
  // 100% 두 화면이면 항등
  const same = [{ dip: PRIMARY.bounds, phys: PRIMARY.bounds, scaleFactor: 1 }];
  assert.deepEqual(geo.physToDipRect(same, { x: 5, y: 6, width: 7, height: 8 }), { x: 5, y: 6, width: 7, height: 8 });
});

test('돌아다니기 목표: 같은 화면, 작업 영역 안, 너무 가깝지 않음', () => {
  let i = 0;
  const seq = [0.9, 0.5];
  const rand = () => seq[i++ % seq.length];
  const t = geo.pickRoamTarget(DISPLAYS, 1, 1280, rand, { allowCross: true, crossChance: 0.2 });
  assert.equal(t.displayId, 1);
  assert.ok(Math.abs(t.x - 1280) >= 150);
  assert.ok(t.x >= 60 && t.x <= 2500);
});

test('돌아다니기 목표: 화면 넘기 허용/금지', () => {
  const rand = () => 0.01;
  assert.equal(geo.pickRoamTarget(DISPLAYS, 1, 100, rand, { allowCross: true }).displayId, 2);
  assert.equal(geo.pickRoamTarget(DISPLAYS, 1, 100, rand, { allowCross: false }).displayId, 1);
  for (let k = 0; k < 200; k++) {
    const t = geo.pickRoamTarget(DISPLAYS, 2, -1000, Math.random);
    const d = DISPLAYS.find((x) => x.id === t.displayId);
    assert.ok(t.x >= d.workArea.x + 60 && t.x <= d.workArea.x + d.workArea.width - 60);
  }
});

test('덜 덮인 쪽', () => {
  const wa = PRIMARY.workArea;
  assert.equal(geo.emptierSide(wa, [{ x: 0, y: 0, width: 1200, height: 1000 }]), 'right');
  assert.equal(geo.emptierSide(wa, [{ x: 1500, y: 0, width: 1000, height: 1000 }]), 'left');
  assert.equal(geo.emptierSide(wa, []), 'left');
});

test('기준점 비율 변환', () => {
  const a = { feet: { x: 200, y: 680 }, bad: null };
  assert.deepEqual(geo.scaleAnchors(a, { width: 400, height: 700 }, { width: 800, height: 1400 }), { feet: { x: 400, y: 1360 } });
});
