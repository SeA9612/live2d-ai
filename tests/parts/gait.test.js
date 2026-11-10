'use strict';
const test = require('node:test');
const assert = require('node:assert');
const G = require('../../app/renderer/character/src/gait');
const C = require('../../app/renderer/character/src/chain');
const H = require('../../app/renderer/character/src/hit');
const RIG = require('../../app/main/parts/rig');

const TUNE = { duty: 0.6, baseHz: 1.7, minHz: 0.9, maxHz: 2.6, strideMin: 0.04, strideMax: 0.16, lift: 0.045 };

test('walkParams: 디딘 발 속도 = 몸 속도(미끄러짐 없음)', () => {
  for (const [speed, ppu] of [[120, 474], [60, 474], [200, 300], [120, 900]]) {
    const w = G.walkParams(speed, ppu, TUNE);
    const footDip = G.stanceFootSpeed(w.stride, w.duty, w.hz) * ppu;
    assert.ok(Math.abs(footDip - speed) < 1e-6, `${speed} vs ${footDip}`);
    assert.ok(w.hz >= TUNE.minHz - 1e-9 && w.hz <= TUNE.maxHz + 1e-9);
  }
  assert.strictEqual(G.walkParams(0, 474, TUNE).hz, 0);
});

test('walkParams: 크기가 커지면(배율↑) 보폭(모델 단위)은 줄고 주기는 유지 범위', () => {
  const a = G.walkParams(120, 300, TUNE), b = G.walkParams(120, 600, TUNE);
  assert.ok(b.stride <= a.stride);
});

test('footAt: 디딤 구간은 직선으로 뒤로, 들기 구간은 위로', () => {
  const s = 0.1, d = 0.6;
  assert.ok(Math.abs(G.footAt(0, d, s, 0.05).dx - 0.05) < 1e-9);
  assert.ok(Math.abs(G.footAt(0.6 - 1e-9, d, s, 0.05).dx + 0.05) < 1e-6);
  assert.strictEqual(G.footAt(0.3, d, s, 0.05).lift, 0);
  assert.ok(G.footAt(0.8, d, s, 0.05).lift > 0.049);
  // 디딤 중 같은 시간 간격이면 같은 거리(일정 속도)
  const a = G.footAt(0.1, d, s, 0).dx - G.footAt(0.2, d, s, 0).dx;
  const b = G.footAt(0.4, d, s, 0).dx - G.footAt(0.5, d, s, 0).dx;
  assert.ok(Math.abs(a - b) < 1e-9);
});

test('walkPose: 시작은 가속, 멈춤은 진폭 0으로 수렴', () => {
  let st = { phase: 0, amp: 0 };
  const legs = { R: { thighLen: 0.19, shinLen: 0.27 }, L: { thighLen: 0.19, shinLen: 0.3 } };
  const opts = { speedDip: 120, dipPerUnit: 474, dir: 1, legs, tune: { ...TUNE, startSec: 0.18, stopSec: 0.3 } };
  let r = G.walkPose(st, 1 / 60, opts);
  assert.ok(r.state.amp > 0 && r.state.amp < 0.5);
  for (let i = 0; i < 60; i++) r = G.walkPose(r.state, 1 / 60, opts);
  assert.ok(r.state.amp > 0.95);
  assert.ok(r.pose.params.ParamAngleX > 0, '오른쪽으로 갈 때 고개도 오른쪽');
  for (let i = 0; i < 90; i++) r = G.walkPose(r.state, 1 / 60, { ...opts, stopping: true });
  assert.ok(r.state.amp < 0.03);
  assert.ok(Math.abs(r.pose.legs.R.hip) < 1 && Math.abs(r.pose.legs.L.hip) < 1);
});

test('blendPose: 양 끝과 크기 기본값', () => {
  const a = G.standPose(), b = G.sitPose(0, {});
  assert.deepStrictEqual(G.blendPose(a, b, 0).legs.R.thighScale, 1);
  assert.ok(Math.abs(G.blendPose(a, b, 1).legs.R.thighScale - b.legs.R.thighScale) < 1e-9);
  const m = G.blendPose(a, b, 0.5).legs.R.thighScale;
  assert.ok(m < 1 && m > b.legs.R.thighScale);
});

test('chain: 항등이면 정점 불변, 회전하면 뿌리 고정·관절 길이 보존', () => {
  const thigh = new Float32Array([0, 0, 0, -0.1, 0, -0.2]);
  const shin = new Float32Array([0, -0.2, 0, -0.3, 0, -0.45]);
  const foot = new Float32Array([0, -0.45, 0.03, -0.5]);
  const joints = [[0, 0], [0, -0.2], [0, -0.45]];
  assert.strictEqual(C.applyChain([[thigh], [shin], [foot]], joints, [0, 0, 0], [1, 1, 1]), null);
  const P = C.applyChain([[thigh], [shin], [foot]], joints, [30, 0, 0], [1, 1, 1], 0.02);
  assert.ok(Math.abs(thigh[0]) < 1e-6 && Math.abs(thigh[1]) < 1e-6, '엉덩이 고정');
  assert.ok(Math.abs(Math.hypot(P[1][0], P[1][1]) - 0.2) < 1e-6, '허벅지 길이 보존');
  assert.ok(P[1][0] > 0, '반시계(+) 회전이면 발이 +x로');
  // 축척: 허벅지 0.5배 → 무릎이 위로
  const t2 = new Float32Array([0, -0.2]);
  const P2 = C.applyChain([[t2], [], []], joints, [0, 0, 0], [0.5, 1, 1], 0.001);
  assert.ok(Math.abs(P2[1][1] + 0.1) < 1e-6);
  assert.ok(Math.abs(t2[1] + 0.1) < 1e-3);
});

test('rig.measureLeg: 겹친 구간 가운데를 무릎으로', () => {
  const thigh = [0, 0, 0.02, 0, 0, -0.3, 0.02, -0.3];
  const shin = [0, -0.25, 0.02, -0.25, 0, -0.55, 0.02, -0.55];
  const foot = [0, -0.5, 0.04, -0.5, 0, -0.62, 0.04, -0.62];
  const l = RIG.measureLeg(thigh, shin, foot);
  assert.ok(Math.abs(l.knee[1] + 0.275) < 1e-9);
  assert.ok(Math.abs(l.ankle[1] + 0.525) < 1e-9);
  assert.strictEqual(l.sole[1], -0.62);
});

test('hit: 삼각형 판정과 우선순위', () => {
  const tri = { v: new Float32Array([0, 0, 1, 0, 0, 1]), idx: new Uint16Array([0, 1, 2]) };
  assert.ok(H.meshContains(tri.v, tri.idx, 0.2, 0.2));
  assert.ok(!H.meshContains(tri.v, tri.idx, 0.8, 0.8), '범위 안이지만 삼각형 밖');
  const regions = [{ id: 'body', drawables: ['b'], priority: 1 }, { id: 'head', drawables: ['h'], priority: 3 }];
  const meshes = { b: tri, h: { v: new Float32Array([0, 0, 0.3, 0, 0, 0.3]), idx: new Uint16Array([0, 1, 2]) } };
  assert.strictEqual(H.hitRegion(regions, (id) => meshes[id], 0.1, 0.1), 'head');
  assert.strictEqual(H.hitRegion(regions, (id) => meshes[id], 0.5, 0.2), 'body');
  assert.strictEqual(H.hitRegion(regions, (id) => meshes[id], 2, 2), null);
});
