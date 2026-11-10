#!/usr/bin/env node
'use strict';
// 우리 모션(motion3.json) 만들기. 키프레임을 짧게 적고 선형 구간으로 펼친다.
// 출력: app/main/parts/assets/motions/*.motion3.json (저장소에 포함, 가져오기 때 parts/움직임/<id>/ours/로 복사)
// 사용: node tools/model/make-motions.cjs
const fs = require('fs');
const path = require('path');
const { motion3Meta } = require('../../app/main/parts/manifest');

const FPS = 30;

// keys: [[t, v], ...] 또는 함수 f(t) (dt 간격으로 표본)
function curve(target, id, keys, dur) {
  let pts;
  if (typeof keys === 'function') {
    pts = [];
    const n = Math.max(2, Math.round(dur * 15));
    for (let i = 0; i <= n; i++) { const t = (dur * i) / n; pts.push([t, keys(t)]); }
  } else pts = keys;
  const seg = [round(pts[0][0]), round(pts[0][1])];
  for (let i = 1; i < pts.length; i++) seg.push(0, round(pts[i][0]), round(pts[i][1]));
  return { Target: target, Id: id, Segments: seg };
}
const round = (x) => Math.round(x * 1000) / 1000;
const P = (id, keys, dur) => curve('Parameter', id, keys, dur);
const O = (id, keys, dur) => curve('PartOpacity', id, keys, dur);
const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
// a→b 사이를 들어갔다 나오는 창 함수(입장 ti초, 퇴장 to초)
const env = (t, dur, ti = 0.35, to = 0.4) => Math.min(ease(t / ti), ease((dur - t) / to));

function motion(dur, curves, loop = false) {
  // 프레임워크는 Model → Parameter → PartOpacity 순서로 곡선을 읽는다
  const order = { Model: 0, Parameter: 1, PartOpacity: 2 };
  curves = curves.slice().sort((a, b) => order[a.Target] - order[b.Target]);
  return {
    Version: 3,
    Meta: { Duration: dur, Fps: FPS, Loop: loop, AreBeziersRestricted: true, ...motion3Meta(curves), UserDataCount: 0, TotalUserDataSize: 0 },
    Curves: curves,
  };
}

const M = {};

// 손 흔들기: 팔B(든 팔)로 바꾸고 오른팔(화면 왼쪽)만 흔든다. 왼팔은 B 자세에서 최대한 내린다.
{
  const d = 2.8;
  M.wave = motion(d, [
    O('PartArmA', [[0, 0], [d, 0]], d),
    O('PartArmB', [[0, 1], [d, 1]], d),
    P('ParamArmRB', (t) => 10 * env(t, d) - 10 * (1 - env(t, d)) + 0 * t, d),
    P('ParamHandRB', (t) => env(t, d) * 10 * Math.sin(t * Math.PI * 2 * 2.2), d),
    P('ParamArmLB', (t) => -10, d),
    P('ParamHandLB', (t) => 10, d),
    P('ParamAngleZ', (t) => env(t, d) * 6, d),
    P('ParamBodyAngleZ', (t) => env(t, d) * 3 * Math.sin(t * Math.PI * 2 * 1.1), d),
    P('ParamEyeLSmile', (t) => env(t, d) * 0.8, d),
    P('ParamEyeRSmile', (t) => env(t, d) * 0.8, d),
  ]);
}

// 생각: 팔B로 손을 턱 쪽에. 고개 갸웃·시선 위
{
  const d = 3.6;
  M.think = motion(d, [
    O('PartArmA', [[0, 0], [d, 0]], d),
    O('PartArmB', [[0, 1], [d, 1]], d),
    P('ParamArmLB', (t) => -10 + 6 * env(t, d, 0.6, 0.6), d),
    P('ParamArmRB', (t) => -10 * env(t, d, 0.6, 0.6), d),
    P('ParamHandLB', (t) => 10 - 10 * env(t, d, 0.6, 0.6), d),
    P('ParamHandRB', (t) => 10, d),
    P('ParamAngleZ', (t) => -9 * env(t, d, 0.8, 0.6), d),
    P('ParamAngleY', (t) => 6 * env(t, d, 0.8, 0.6), d),
    P('ParamEyeBallY', (t) => 0.7 * env(t, d, 0.6, 0.6), d),
    P('ParamEyeBallX', (t) => 0.5 * env(t, d, 0.6, 0.6), d),
  ]);
}

// 가리키기: 오른팔B를 바깥으로 뻗는다
{
  const d = 2.2;
  M.point = motion(d, [
    O('PartArmA', [[0, 0], [d, 0]], d),
    O('PartArmB', [[0, 1], [d, 1]], d),
    P('ParamArmRB', (t) => 10 * env(t, d, 0.3, 0.4), d),
    P('ParamHandRB', (t) => -10 * env(t, d, 0.3, 0.4), d),
    P('ParamArmLB', () => -10, d),
    P('ParamAngleX', (t) => -12 * env(t, d, 0.3, 0.4), d),
    P('ParamEyeBallX', (t) => -0.8 * env(t, d, 0.3, 0.4), d),
    P('ParamBodyAngleX', (t) => -4 * env(t, d, 0.3, 0.4), d),
  ]);
}

// 끄덕임 2번
{
  const d = 1.2;
  M.nod = motion(d, [
    P('ParamAngleY', (t) => -12 * Math.max(0, Math.sin((t / d) * Math.PI * 2)) * env(t, d, 0.1, 0.2), d),
    P('ParamBodyAngleY', (t) => -3 * Math.max(0, Math.sin((t / d) * Math.PI * 2)), d),
  ]);
}

// 머리 쓰다듬기 반응: 눈 감고 좌우로 살랑, 볼 붉힘
{
  const d = 2.6;
  M.head_pat = motion(d, [
    P('ParamEyeLSmile', (t) => env(t, d, 0.2, 0.5), d),
    P('ParamEyeRSmile', (t) => env(t, d, 0.2, 0.5), d),
    P('ParamEyeLOpen', (t) => 1 - 0.75 * env(t, d, 0.2, 0.5), d),
    P('ParamEyeROpen', (t) => 1 - 0.75 * env(t, d, 0.2, 0.5), d),
    P('ParamCheek', (t) => env(t, d, 0.3, 0.6), d),
    P('ParamMouthForm', () => 1, d),
    P('ParamAngleZ', (t) => 8 * Math.sin((t / d) * Math.PI * 4) * env(t, d, 0.2, 0.5), d),
    P('ParamAngleY', (t) => -6 * env(t, d, 0.2, 0.5), d),
    P('ParamBodyAngleZ', (t) => 2.5 * Math.sin((t / d) * Math.PI * 4) * env(t, d, 0.2, 0.5), d),
    P('ParamShoulder', (t) => 0.6 * env(t, d, 0.2, 0.5), d),
  ]);
}

const out = path.resolve(__dirname, '..', '..', 'app', 'main', 'parts', 'assets', 'motions');
fs.mkdirSync(out, { recursive: true });
for (const [name, m] of Object.entries(M)) {
  fs.writeFileSync(path.join(out, `${name}.motion3.json`), JSON.stringify(m, null, 1));
  console.log(`${name}.motion3.json  ${m.Meta.Duration}s  곡선 ${m.Meta.CurveCount}`);
}
module.exports = { motion, curve };
