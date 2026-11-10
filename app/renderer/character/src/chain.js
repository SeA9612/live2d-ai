'use strict';
// 관절 체인 정점 변형(순수 함수). 마디 3개(예: 허벅지·정강이·발 / 위팔·아래팔·손).
// joints: [p0, p1, p2] 각 [x,y] (현재 프레임 측정값), angles: [a0,a1,a2] 도, scales: [s0,s1,s2] (마디 축 방향 길이 비율)
// meshes: [[Float32Array...], [...], [...]] 마디별 정점 배열(제자리 수정). r: 관절 섞기 반경(단위)

const DEG = Math.PI / 180;

function unit(ax, ay) {
  const l = Math.hypot(ax, ay) || 1;
  return [ax / l, ay / l];
}

function sstep(e0, e1, x) {
  let t = (x - e0) / (e1 - e0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

// 변환 하나: q = P + R(A) * S(v - p) ; S는 축 u 방향 성분만 s배
function makeT(px, py, Px, Py, A, s, ux, uy) {
  const c = Math.cos(A * DEG), sn = Math.sin(A * DEG);
  return (x, y, out) => {
    let dx = x - px, dy = y - py;
    if (s !== 1) {
      const a = dx * ux + dy * uy;
      const k = a * (s - 1);
      dx += ux * k; dy += uy * k;
    }
    out[0] = Px + dx * c - dy * sn;
    out[1] = Py + dx * sn + dy * c;
  };
}

function isIdentity(angles, scales) {
  for (const a of angles) if (Math.abs(a) > 1e-4) return false;
  for (const s of scales) if (Math.abs(s - 1) > 1e-4) return false;
  return true;
}

// 체인의 변환 함수 3개와 변형 후 관절 위치를 만든다
function buildChain(joints, angles, scales) {
  const [p0, p1, p2] = joints;
  const u0 = unit(p1[0] - p0[0], p1[1] - p0[1]);
  const u1 = unit(p2[0] - p1[0], p2[1] - p1[1]);
  const A0 = angles[0], A1 = A0 + angles[1], A2 = A1 + (angles[2] || 0);
  const T0 = makeT(p0[0], p0[1], p0[0], p0[1], A0, scales[0], u0[0], u0[1]);
  const q = [0, 0];
  T0(p1[0], p1[1], q);
  const P1 = [q[0], q[1]];
  const T1 = makeT(p1[0], p1[1], P1[0], P1[1], A1, scales[1], u1[0], u1[1]);
  T1(p2[0], p2[1], q);
  const P2 = [q[0], q[1]];
  const T2 = makeT(p2[0], p2[1], P2[0], P2[1], A2, scales[2] || 1, u1[0], u1[1]);
  return { T: [T0, T1, T2], u0, u1, P: [p0, P1, P2] };
}

function applyChain(meshes, joints, angles, scales, r = 0.03) {
  if (isIdentity(angles, scales)) return null;
  const ch = buildChain(joints, angles, scales);
  const [T0, T1, T2] = ch.T;
  const [p0, p1, p2] = joints;
  void p0;
  const a = [0, 0], b = [0, 0], c = [0, 0];
  // 마디 0
  for (const v of meshes[0] || []) {
    for (let i = 0; i + 1 < v.length; i += 2) {
      const x = v[i], y = v[i + 1];
      const w1 = sstep(-r, r, (x - p1[0]) * ch.u0[0] + (y - p1[1]) * ch.u0[1]);
      T0(x, y, a);
      if (w1 > 0) { T1(x, y, b); a[0] += (b[0] - a[0]) * w1; a[1] += (b[1] - a[1]) * w1; }
      v[i] = a[0]; v[i + 1] = a[1];
    }
  }
  // 마디 1
  for (const v of meshes[1] || []) {
    for (let i = 0; i + 1 < v.length; i += 2) {
      const x = v[i], y = v[i + 1];
      const w0 = 1 - sstep(-r, r, (x - p1[0]) * ch.u0[0] + (y - p1[1]) * ch.u0[1]);
      const w2 = sstep(-r, r, (x - p2[0]) * ch.u1[0] + (y - p2[1]) * ch.u1[1]);
      T1(x, y, a);
      if (w0 > 0) { T0(x, y, b); a[0] += (b[0] - a[0]) * w0; a[1] += (b[1] - a[1]) * w0; }
      if (w2 > 0) { T2(x, y, c); a[0] += (c[0] - a[0]) * w2; a[1] += (c[1] - a[1]) * w2; }
      v[i] = a[0]; v[i + 1] = a[1];
    }
  }
  // 마디 2
  for (const v of meshes[2] || []) {
    for (let i = 0; i + 1 < v.length; i += 2) {
      const x = v[i], y = v[i + 1];
      const w1 = 1 - sstep(-r, r, (x - p2[0]) * ch.u1[0] + (y - p2[1]) * ch.u1[1]);
      T2(x, y, a);
      if (w1 > 0) { T1(x, y, b); a[0] += (b[0] - a[0]) * w1; a[1] += (b[1] - a[1]) * w1; }
      v[i] = a[0]; v[i + 1] = a[1];
    }
  }
  return ch.P;
}

// 점 하나를 체인 변형으로 옮긴다(기준점 계산용). seg: 그 점이 속한 마디
function transformPoint(pt, seg, joints, angles, scales) {
  const ch = buildChain(joints, angles, scales);
  const o = [0, 0];
  ch.T[seg](pt[0], pt[1], o);
  return o;
}

module.exports = { applyChain, buildChain, transformPoint, isIdentity };
