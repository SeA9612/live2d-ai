'use strict';
// 1차 검수 F3: 바닥 앉기 자세(정점 변형) 계산, Cubism SDK 없음 안내.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../../app/renderer/character/src/gait');
const C = require('../../app/renderer/character/src/chain');
const M = require('../../app/main/parts/manifest');
const { checkCubism, CUBISM_MISSING_MESSAGE } = require('../../app/main/parts');
const { runOnce, tmpBase, SRC } = require('./firstrun.helper');

// 히요리 다리 비율에 가까운 가짜 관절(모델 단위, y 위쪽 +)
const LEG = (x) => ({ hip: [x, -0.2], knee: [x, -0.39], ankle: [x, -0.63], sole: [x, -0.67] });

function soleAfter(pose, side) {
  const j = LEG(side === 'R' ? -0.05 : 0.05);
  const q = pose.legs[side];
  return C.transformPoint(j.sole, 2, [j.hip, j.knee, j.ankle], [q.hip, q.knee, q.ankle], [q.thighScale, q.shinScale, 1]);
}

test('바닥 앉기 자세: 다리를 앞으로 뻗어(단축) 발끝이 선 자세보다 높고, 좌우 대칭', () => {
  const p = G.floorSitPose(0, M.defaultTuning().floor);
  for (const s of ['R', 'L']) {
    assert.ok(p.legs[s].thighScale < 0.5 && p.legs[s].shinScale < 0.6, '허벅지·정강이 모두 단축(앞으로 뻗음)');
  }
  assert.equal(p.legs.R.hip, -p.legs.L.hip);
  assert.equal(p.legs.R.knee, -p.legs.L.knee);
  assert.equal(p.arms.R.shoulder, -p.arms.L.shoulder);
  const stand = -0.67;
  const r = soleAfter(p, 'R'), l = soleAfter(p, 'L');
  assert.ok(r[1] > stand + 0.2 && l[1] > stand + 0.2, `발끝이 충분히 올라옴: ${r[1]}, ${l[1]}`);
  assert.ok(r[1] < -0.2, '발끝은 엉덩이보다 아래(정면에서 앞으로 뻗은 다리)');
  assert.ok(r[0] < -0.05 && l[0] > 0.05, '두 발이 바깥으로 벌어짐');
});

test('바닥 앉기 자세: 창 위 앉기(sitPose)와 달리 정강이를 늘어뜨리지 않는다, 숨쉬듯 조금만 움직인다', () => {
  const sit = G.sitPose(0, M.defaultTuning().sit);
  const floor = G.floorSitPose(0, M.defaultTuning().floor);
  assert.equal(sit.legs.R.shinScale, 1);
  assert.ok(floor.legs.R.shinScale < 1);
  const a = G.floorSitPose(0.5, {}), b = G.floorSitPose(2.7, {});
  assert.ok(Math.abs(a.legs.R.knee - b.legs.R.knee) < 3);
  // 서기 ↔ 바닥 앉기 섞기(전환)가 끊기지 않는다
  const mid = G.blendPose(G.standPose(), floor, 0.5);
  assert.ok(mid.legs.R.thighScale < 1 && mid.legs.R.thighScale > floor.legs.R.thighScale);
});

test('defaultTuning에 바닥 앉기 값이 있다(도구로 조정 가능)', () => {
  const t = M.defaultTuning();
  assert.ok(t.floor && t.floor.thighScale > 0 && t.floor.shinScale > 0);
});

test('Cubism 표시 파일 검사: Core·렌더러 묶음 중 빠진 것을 알려 준다', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-dist-'));
  try {
    assert.deepEqual(checkCubism(d), { ok: false, missing: ['live2dcubismcore.min.js', 'character.js'] });
    fs.writeFileSync(path.join(d, 'character.js'), '');
    assert.deepEqual(checkCubism(d).missing, ['live2dcubismcore.min.js']);
    fs.writeFileSync(path.join(d, 'live2dcubismcore.min.js'), '');
    assert.equal(checkCubism(d).ok, true);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  assert.match(CUBISM_MISSING_MESSAGE, /Cubism SDK.*없어요.*setup\.ps1/);
});

test('캐릭터 창 안내 파일: 두 파일이 없을 때만 안내를 띄우고 renderer.ready를 대신 보낸다', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../app/renderer/character/index.html'), 'utf8');
  assert.ok(html.indexOf('boot.js') > html.indexOf('dist/character.js'), '묶음 다음에 읽는다');
  const vm = require('vm');
  const code = fs.readFileSync(path.join(__dirname, '../../app/renderer/character/boot.js'), 'utf8');
  const run = (win) => {
    const added = [];
    const emitted = [];
    const doc = { createElement: () => ({ setAttribute() {}, appendChild(c) { this.child = c; } }), body: { appendChild: (e) => added.push(e) } };
    win.live2dai = { emit: (t, p) => emitted.push([t, p]) };
    vm.runInNewContext(code, { window: win, document: doc });
    return { added, emitted };
  };
  const okRun = run({ Live2DCubismCore: {}, __l2d: {} });
  assert.equal(okRun.added.length, 0);
  assert.equal(okRun.emitted.length, 0);
  const none = run({});
  assert.equal(none.added.length, 1);
  assert.match(none.added[0].textContent, /캐릭터 표시 파일\(Cubism SDK\)이 없어요\. setup\.ps1을 실행해 주세요\./);
  assert.deepEqual(none.emitted.map((e) => e[0]), ['renderer.ready', 'renderer.error']);
  const noCore = run({ __l2d: {} });
  assert.deepEqual(noCore.emitted.map((e) => e[0]), ['renderer.error'], '묶음이 있으면 준비 알림은 묶음이 보낸다');
});

const skip = fs.existsSync(SRC) ? false : '원본 모델 없음';

test('Cubism 없음: 첫 renderer.ready에 app.notice를 한 번만 보낸다(채팅 창이 먼저 떠도)', { skip }, async () => {
  const base = tmpBase();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-nodist-'));
  process.env.L2D_CHARACTER_DIST = empty;
  try {
    const { ctx, events } = await runOnce(base);
    ctx.bus.emitEvent('renderer.ready', { windowRole: 'chat' });
    ctx.bus.emitEvent('renderer.ready', { windowRole: 'character' });
    const notices = events.filter((e) => e.type === 'app.notice' && e.code === 'cubism-missing');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].message, CUBISM_MISSING_MESSAGE);
  } finally {
    delete process.env.L2D_CHARACTER_DIST;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('Cubism 있음: 안내를 보내지 않는다', { skip }, async () => {
  const base = tmpBase();
  const full = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-dist-'));
  for (const f of ['live2dcubismcore.min.js', 'character.js']) fs.writeFileSync(path.join(full, f), '');
  process.env.L2D_CHARACTER_DIST = full;
  try {
    const { ctx, events } = await runOnce(base);
    ctx.bus.emitEvent('renderer.ready', { windowRole: 'character' });
    assert.equal(events.filter((e) => e.type === 'app.notice').length, 0);
  } finally {
    delete process.env.L2D_CHARACTER_DIST;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(full, { recursive: true, force: true });
  }
});
