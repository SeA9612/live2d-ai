'use strict';
// 걷기·앉기·기대기 관절 계산(순수 함수). 렌더러와 tests/parts가 같이 쓴다.
// 단위: 길이 = Core 단위(모델), 각도 = 도(반시계 +), 속도 = DIP/초.

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
const smoothstep = (e0, e1, x) => smooth((x - e0) / (e1 - e0));
const DEG = Math.PI / 180;

// 지수 감쇠로 목표에 다가가기(프레임률과 무관)
function approach(cur, target, rate, dt) {
  return target + (cur - target) * Math.exp(-rate * dt);
}

// 보폭·주기: 디딘 발이 미끄러지지 않게 (보폭 × 주파수 / 디딤 비율 = 속도)
// dipPerUnit: 현재 화면 배율(모델 1단위 = 몇 DIP)
function walkParams(speedDip, dipPerUnit, tune) {
  const t = tune || {};
  const duty = t.duty || 0.6;
  const v = Math.max(0, speedDip || 0);
  if (!v || !dipPerUnit) return { stride: 0, hz: 0, duty, speedUnits: 0 };
  const vu = v / dipPerUnit; // 모델 단위/초
  let stride = clamp((duty * vu) / (t.baseHz || 1.7), t.strideMin || 0.04, t.strideMax || 0.16);
  let hz = (duty * vu) / stride;
  if (hz > (t.maxHz || 2.6)) { hz = t.maxHz || 2.6; stride = (duty * vu) / hz; }
  if (hz < (t.minHz || 0.9)) { hz = t.minHz || 0.9; stride = (duty * vu) / hz; }
  return { stride, hz, duty, speedUnits: vu };
}

// 한 다리의 발 위치(엉덩이 기준). phase 0~1. dx>0 = 진행 방향 앞.
// 디딤(0~duty): 앞 → 뒤로 일정 속도, 들기(duty~1): 들어 올려 앞으로
function footAt(phase, duty, stride, lift) {
  const p = ((phase % 1) + 1) % 1;
  if (p < duty) {
    return { dx: stride / 2 - (stride * p) / duty, lift: 0, stance: true };
  }
  const u = (p - duty) / (1 - duty);
  return { dx: -stride / 2 + stride * smooth(u), lift: lift * Math.sin(Math.PI * u), stance: false };
}

// 디딘 발의 미끄러짐 속도(단위/초) — 테스트용: 몸 속도와 같아야 한다
function stanceFootSpeed(stride, duty, hz) { return (stride / duty) * hz; }

// 몸 상하(발 디딤에 맞춰 한 주기 두 번). 위(+)
function bodyBob(phase, amp) { return amp * (0.5 - 0.5 * Math.cos(4 * Math.PI * phase)) - amp * 0.5; }

// 정면 그림에서의 다리 관절: 옆걸음 이동(dx)은 엉덩이 회전, 들기(lift)는 정강이·허벅지 단축으로 표현
function legFromFoot(dx, lift, thighLen, shinLen, dir, kneeLiftDeg = 14) {
  const L = thighLen + shinLen;
  const hip = Math.asin(clamp((dx * dir) / L, -0.6, 0.6)) / DEG;
  const lf = clamp(lift / Math.max(1e-6, shinLen), 0, 0.6);
  return {
    hip,
    knee: -hip * 0.35 + dir * kneeLiftDeg * clamp(lf / 0.16, 0, 1),
    ankle: -hip * 0.5,
    thighScale: 1 - lf * 0.25,
    shinScale: 1 - lf * 0.9,
  };
}

const ZERO_LEG = { hip: 0, knee: 0, ankle: 0, thighScale: 1, shinScale: 1 };
const ZERO_ARM = { shoulder: 0, elbow: 0, wrist: 0 };

function standPose() {
  return {
    legs: { R: { ...ZERO_LEG }, L: { ...ZERO_LEG } },
    arms: { R: { ...ZERO_ARM }, L: { ...ZERO_ARM } },
    body: { dx: 0, dy: 0, rot: 0 },
    params: {},
  };
}

// 걷기 한 프레임. state: { phase, amp } 를 갱신해 돌려준다. dir: +1 오른쪽, -1 왼쪽
function walkPose(state, dt, opts) {
  const { speedDip, dipPerUnit, dir, legs, tune, stopping } = opts;
  const t = tune || {};
  const wp = walkParams(speedDip, dipPerUnit, t);
  const targetAmp = stopping ? 0 : 1;
  const rate = stopping ? 1 / Math.max(0.05, t.stopSec || 0.3) : 1 / Math.max(0.05, t.startSec || 0.18);
  const amp = approach(state.amp || 0, targetAmp, rate * 3, dt);
  const hz = wp.hz || (t.baseHz || 1.7);
  const phase = (state.phase + hz * dt) % 1;
  const pose = standPose();
  const sides = [['R', 0], ['L', 0.5]];
  // 화면 왼쪽 다리(R)가 진행 방향 쪽이면 먼저 내딛는다
  for (const [side, off] of sides) {
    const f = footAt(phase + off, wp.duty, wp.stride || 0.06, t.lift || 0.045);
    const leg = legs && legs[side];
    const thighLen = leg ? leg.thighLen : 0.19;
    const shinLen = leg ? leg.shinLen : 0.28;
    const j = legFromFoot(f.dx * amp, f.lift * amp, thighLen, shinLen, dir, t.kneeLift || 14);
    pose.legs[side] = j;
  }
  pose.body.dy = bodyBob(phase, (t.bob || 0.006) * amp);
  pose.body.rot = -dir * 1.2 * amp;
  const sw = Math.sin(phase * 2 * Math.PI) * (t.armSwing || 5) * amp;
  pose.params = {
    ParamAngleX: dir * (t.turnAngleX || 14) * amp,
    ParamBodyAngleX: dir * (t.turnBodyX || 6) * amp,
    ParamEyeBallX: dir * 0.6 * amp,
    ParamBodyAngleZ: Math.sin(phase * 2 * Math.PI) * 2 * amp,
    ParamArmRA: sw,
    ParamArmLA: -sw,
  };
  return { pose, state: { phase, amp }, wp };
}

// 창 위 가장자리에 걸터앉기. 허벅지를 앞으로 단축, 정강이는 늘어뜨려 천천히 흔든다
function sitPose(time, tune) {
  const t = tune || {};
  const p = standPose();
  const sw = Math.sin(time * 2 * Math.PI * (t.shinHz || 0.35));
  const sw2 = Math.sin(time * 2 * Math.PI * (t.shinHz || 0.35) + 1.9);
  const spread = t.thighSpread || 6;
  p.legs.R = { hip: -spread, knee: spread + (t.shinSwing || 6) * sw, ankle: 4 * sw, thighScale: t.thighScale || 0.32, shinScale: 1 };
  p.legs.L = { hip: spread, knee: -spread + (t.shinSwing || 6) * sw2, ankle: 4 * sw2, thighScale: t.thighScale || 0.32, shinScale: 1 };
  // 손을 무릎 위로: 아래팔을 안쪽으로
  p.arms.R = { shoulder: (t.upperIn || 6), elbow: (t.handsLap || 26), wrist: 0 };
  p.arms.L = { shoulder: -(t.upperIn || 6), elbow: -(t.handsLap || 26), wrist: 0 };
  p.params = { ParamBodyAngleY: -(t.bodyLean || 3), ParamAngleY: -3, ParamSkirt2: 0.3 };
  return p;
}

// 바닥(작업 표시줄 위)에 앉기: 정면 그림이라 다리를 앞으로 뻗은 모습을 허벅지·정강이 단축으로 표현한다.
// 허벅지는 바깥으로 벌리고(엉덩이 각), 정강이는 안쪽으로 모아 발끝이 바닥선에 닿는다. 손은 무릎(무릎 위 치마) 쪽에 모은다.
// 창 위 앉기(sitPose)와 같은 체인 변형을 쓰고, 다리를 늘어뜨리지 않는 점만 다르다.
function floorSitPose(time, tune) {
  const t = tune || {};
  const p = standPose();
  const br = Math.sin(time * 2 * Math.PI * (t.swayHz || 0.22));
  const spread = t.thighSpread == null ? 16 : t.thighSpread;
  const kneeIn = t.kneeIn == null ? 12 : t.kneeIn;
  const ts = t.thighScale || 0.3;
  const ss = t.shinScale || 0.42;
  p.legs.R = { hip: -spread, knee: kneeIn + 1.2 * br, ankle: -6, thighScale: ts, shinScale: ss };
  p.legs.L = { hip: spread, knee: -kneeIn - 1.2 * br, ankle: 6, thighScale: ts, shinScale: ss };
  const inn = t.upperIn == null ? 4 : t.upperIn;
  const lap = t.handsLap == null ? 22 : t.handsLap;
  p.arms.R = { shoulder: inn, elbow: lap, wrist: 0 };
  p.arms.L = { shoulder: -inn, elbow: -lap, wrist: 0 };
  p.params = { ParamBodyAngleY: -(t.bodyLean || 2), ParamAngleY: -2, ParamSkirt2: t.skirt == null ? 0.6 : t.skirt, ParamBodyAngleZ: 0.8 * br };
  return p;
}

// 창 옆면(화면 오른쪽에 창)에 기대기: 몸을 오른쪽으로 기울이고 왼팔(화면 오른쪽) 팔꿈치를 창에 댄다
function leanPose(time, tune) {
  const t = tune || {};
  const p = standPose();
  p.body.rot = -(t.tilt || 7); // 시계 방향 = 오른쪽으로 기움
  p.arms.L = { shoulder: t.upperOut || 52, elbow: t.foreUp || 118, wrist: -20 };
  p.arms.R = { shoulder: 0, elbow: 4 + Math.sin(time * 0.8) * 1.5, wrist: 0 };
  // 다리: 바깥(왼쪽 다리=R)은 살짝 교차하듯 안쪽으로
  p.legs.R = { hip: 4, knee: -2, ankle: -2, thighScale: 1, shinScale: 1 };
  p.legs.L = { hip: 2, knee: 0, ankle: 0, thighScale: 1, shinScale: 1 };
  p.params = { ParamBodyAngleZ: -4, ParamAngleZ: 6, ParamAngleX: -6, ParamBodyAngleX: -3, ParamLeg: 0.6 };
  return p;
}

// 끌려가는 중: 다리는 진자처럼, 팔은 버둥. vx,vy = 창 속도(DIP/초)
function dragPose(time, vx, vy, tune) {
  const t = tune || {};
  const p = standPose();
  const fl = clamp(Math.hypot(vx, vy) / 900, 0, 1);
  const swing = clamp(-vx / 60, -(t.legSwing || 10) * 1.5, (t.legSwing || 10) * 1.5);
  const k = (t.flail || 14);
  p.legs.R = { hip: swing + Math.sin(time * 9) * 6 * (0.4 + fl), knee: Math.sin(time * 9 + 1) * 10 * (0.3 + fl), ankle: 0, thighScale: 0.92, shinScale: 0.95 };
  p.legs.L = { hip: swing + Math.sin(time * 9 + 2.4) * 6 * (0.4 + fl), knee: Math.sin(time * 9 + 3.4) * 10 * (0.3 + fl), ankle: 0, thighScale: 0.92, shinScale: 0.95 };
  p.arms.R = { shoulder: -(k + 14 * Math.sin(time * 11)), elbow: -10 - 12 * Math.sin(time * 11 + 1), wrist: 0 };
  p.arms.L = { shoulder: k + 14 * Math.sin(time * 11 + 2), elbow: 10 + 12 * Math.sin(time * 11 + 3), wrist: 0 };
  p.body.rot = clamp(-vx / 150, -8, 8);
  p.params = { ParamBodyAngleZ: clamp(-vx / 80, -10, 10), ParamAngleZ: clamp(vx / 70, -12, 12), ParamShoulder: 0.8 };
  return p;
}

// 이동 사이 짧은 깡충: 무릎을 굽히고 팔을 살짝 든다
function hopPose(u) {
  const p = standPose();
  const k = Math.sin(Math.PI * clamp(u, 0, 1));
  p.legs.R = { hip: -4 * k, knee: 8 * k, ankle: 0, thighScale: 1 - 0.3 * k, shinScale: 1 - 0.25 * k };
  p.legs.L = { hip: 4 * k, knee: -8 * k, ankle: 0, thighScale: 1 - 0.3 * k, shinScale: 1 - 0.25 * k };
  p.arms.R = { shoulder: -18 * k, elbow: -10 * k, wrist: 0 };
  p.arms.L = { shoulder: 18 * k, elbow: 10 * k, wrist: 0 };
  p.params = { ParamShoulder: 0.5 * k };
  return p;
}

function lerpObj(a, b, t) {
  const out = {};
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const x = a && a[k], y = b && b[k];
    if (typeof x === 'object' || typeof y === 'object') out[k] = lerpObj(x || {}, y || {}, t);
    else {
      const def = k === 'thighScale' || k === 'shinScale' ? 1 : 0;
      out[k] = lerp(x == null ? def : x, y == null ? def : y, t);
    }
  }
  return out;
}

// 두 자세 섞기(t=0 → a, 1 → b)
function blendPose(a, b, t) { return lerpObj(a, b, smooth(t)); }

// 2D 회전·축 방향 축척 도우미 ──────────────────────────────
function rot(x, y, deg) {
  const c = Math.cos(deg * DEG), s = Math.sin(deg * DEG);
  return [x * c - y * s, x * s + y * c];
}

module.exports = {
  clamp, lerp, smooth, smoothstep, approach, DEG,
  walkParams, footAt, stanceFootSpeed, bodyBob, legFromFoot,
  standPose, walkPose, sitPose, floorSitPose, leanPose, dragPose, hopPose, blendPose, rot,
};
