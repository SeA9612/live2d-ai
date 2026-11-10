'use strict';
// 정점 데이터에서 관절·기준점을 재는 순수 함수 모음. 메인(등록)과 렌더러(로드 시 재측정)가 같이 쓴다.
// 좌표: Core 단위, y 위(+). 정점 배열은 [x0,y0,x1,y1,...].

function bbox(v) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i + 1 < v.length; i += 2) {
    const x = v[i], y = v[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function unionBox(boxes) {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const x of boxes) {
    if (!x) continue;
    b.minX = Math.min(b.minX, x.minX); b.minY = Math.min(b.minY, x.minY);
    b.maxX = Math.max(b.maxX, x.maxX); b.maxY = Math.max(b.maxY, x.maxY);
  }
  return Number.isFinite(b.minX) ? b : null;
}

// y가 [y0,y1] 띠 안에 있는 정점들의 평균 x
function meanXInBand(v, y0, y1) {
  let s = 0, n = 0;
  for (let i = 0; i + 1 < v.length; i += 2) {
    if (v[i + 1] >= y0 && v[i + 1] <= y1) { s += v[i]; n++; }
  }
  return n ? s / n : null;
}

// 위쪽 마디(upper)의 아래 끝과 아래쪽 마디(lower)의 위 끝이 겹치는 곳을 관절로 본다
function jointBetween(upper, lower) {
  const bu = bbox(upper), bl = bbox(lower);
  const y = (bu.minY + bl.maxY) / 2;
  const bandU = Math.max(0.01, (bu.maxY - bu.minY) * 0.12);
  const bandL = Math.max(0.01, (bl.maxY - bl.minY) * 0.12);
  const xu = meanXInBand(upper, bu.minY, bu.minY + bandU);
  const xl = meanXInBand(lower, bl.maxY - bandL, bl.maxY);
  const xs = [xu, xl].filter((x) => x != null);
  const x = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : (bu.minX + bu.maxX) / 2;
  return [x, y];
}

function topCenter(v, frac = 0.1) {
  const b = bbox(v);
  const band = Math.max(0.01, (b.maxY - b.minY) * frac);
  const x = meanXInBand(v, b.maxY - band, b.maxY);
  return [x != null ? x : (b.minX + b.maxX) / 2, b.maxY - band * 0.5];
}

function bottomCenter(v, frac = 0.1) {
  const b = bbox(v);
  const band = Math.max(0.005, (b.maxY - b.minY) * frac);
  const x = meanXInBand(v, b.minY, b.minY + band);
  return [x != null ? x : (b.minX + b.maxX) / 2, b.minY];
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// 다리 체인(허벅지·정강이·발) 측정
function measureLeg(thigh, shin, foot) {
  const hip = topCenter(thigh, 0.15);
  const knee = jointBetween(thigh, shin);
  const ankle = jointBetween(shin, foot);
  const sole = bottomCenter(foot, 0.15);
  return { hip, knee, ankle, sole, thighLen: dist(hip, knee), shinLen: dist(knee, ankle) };
}

// 팔 체인(위팔·아래팔) 측정
function measureArm(upper, fore) {
  const shoulder = topCenter(upper, 0.12);
  const elbow = jointBetween(upper, fore);
  const wrist = bottomCenter(fore, 0.12);
  return { shoulder, elbow, wrist, upperLen: dist(shoulder, elbow), foreLen: dist(elbow, wrist) };
}

const round = (x) => Math.round(x * 10000) / 10000;
const rp = (p) => [round(p[0]), round(p[1])];
function roundDeep(o) {
  if (Array.isArray(o)) return o.length === 2 && typeof o[0] === 'number' ? rp(o) : o.map(roundDeep);
  if (o && typeof o === 'object') { const r = {}; for (const [k, v] of Object.entries(o)) r[k] = roundDeep(v); return r; }
  return typeof o === 'number' ? round(o) : o;
}

// drawables: [{id, vertices}] 또는 Map(id→vertices). rigDef: appearance.json의 rig 정의
function measureRig(drawables, rigDef) {
  const get = (id) => {
    if (drawables instanceof Map) return drawables.get(id) || null;
    const d = drawables.find((x) => x.id === id);
    return d ? d.vertices : null;
  };
  const out = {};
  const all = drawables instanceof Map ? [...drawables.values()] : drawables.map((d) => d.vertices);
  out.extent = bbox(all.flatMap((v) => Array.from(v)));
  if (rigDef && rigDef.legs) {
    out.legs = {};
    for (const side of ['R', 'L']) {
      const s = rigDef.legs[side];
      if (!s) continue;
      const t = get(s.thigh), sh = get(s.shin), f = get(s.foot);
      if (t && sh && f) out.legs[side] = measureLeg(t, sh, f);
    }
  }
  if (rigDef && rigDef.arms) {
    out.arms = {};
    for (const side of ['R', 'L']) {
      const s = rigDef.arms[side];
      if (!s) continue;
      const u = get(s.upper), f = get(s.fore);
      if (u && f) out.arms[side] = measureArm(u, f);
    }
  }
  if (rigDef && rigDef.head) {
    out.head = unionBox(rigDef.head.map((id) => { const v = get(id); return v ? bbox(v) : null; }));
  }
  if (rigDef && rigDef.body) {
    out.body = unionBox(rigDef.body.map((id) => { const v = get(id); return v ? bbox(v) : null; }));
  }
  // 기준점: 발바닥 중앙(두 발 중 낮은 쪽 y), 앉는 점(엉덩이 높이), 기대는 팔꿈치(캐릭터 왼팔 = 화면 오른쪽)
  const legs = out.legs || {};
  if (legs.R && legs.L) {
    out.feet = [(legs.R.sole[0] + legs.L.sole[0]) / 2, Math.min(legs.R.sole[1], legs.L.sole[1])];
    out.seat = [(legs.R.hip[0] + legs.L.hip[0]) / 2, (legs.R.hip[1] + legs.L.hip[1]) / 2];
  } else {
    out.feet = [(out.extent.minX + out.extent.maxX) / 2, out.extent.minY];
    out.seat = [out.feet[0], out.extent.minY + (out.extent.maxY - out.extent.minY) * 0.45];
  }
  const arms = out.arms || {};
  if (arms.L) out.leanElbow = arms.L.elbow;
  return roundDeep(out);
}

// 알려진 모델의 rig 정의. drawable id가 모두 있으면 적용한다.
const PRESETS = [
  {
    name: 'hiyori_pro',
    match: ['ArtMesh101', 'ArtMesh102', 'ArtMesh106', 'ArtMesh103', 'ArtMesh104', 'ArtMesh105', 'ArtMesh72', 'ArtMesh75', 'ArtMesh51', 'HitArea'],
    rig: {
      legs: {
        R: { thigh: 'ArtMesh101', shin: 'ArtMesh102', foot: 'ArtMesh106' },
        L: { thigh: 'ArtMesh103', shin: 'ArtMesh104', foot: 'ArtMesh105' },
        occluder: 'ArtMesh100',
        limits: { hip: [-25, 35], knee: [-10, 60], ankle: [-20, 20] },
      },
      arms: {
        R: { upper: 'ArtMesh72', fore: 'ArtMesh71', hand: ['ArtMesh70', 'ArtMesh73', 'ArtMesh74'], part: 'PartArmA' },
        L: { upper: 'ArtMesh75', fore: 'ArtMesh77', hand: ['ArtMesh76', 'ArtMesh78', 'ArtMesh79'], part: 'PartArmA' },
      },
      head: ['ArtMesh51', 'ArtMesh50', 'ArtMesh52', 'ArtMesh53'],
      body: ['ArtMesh99', 'ArtMesh100'],
    },
    hitRegions: [
      // 머리 = 얼굴·귀·앞머리·머리 위쪽 메시(원본 HitArea에는 머리가 없어 우리가 정의)
      { id: 'head', type: 'drawables', drawables: ['ArtMesh51', 'ArtMesh50', 'ArtMesh52', 'ArtMesh53', 'ArtMesh56', 'ArtMesh63', 'ArtMesh57', 'ArtMesh58', 'ArtMesh59', 'ArtMesh60'], padding: 0.01, priority: 3 },
      { id: 'legs', type: 'drawables', drawables: ['ArtMesh101', 'ArtMesh102', 'ArtMesh103', 'ArtMesh104', 'ArtMesh105', 'ArtMesh106'], priority: 2 },
      { id: 'body', type: 'drawables', drawables: ['HitArea', 'ArtMesh99', 'ArtMesh100', 'ArtMesh71', 'ArtMesh72', 'ArtMesh75', 'ArtMesh77', 'ArtMesh64'], priority: 1 },
    ],
  },
];

function findPreset(ids) {
  const set = new Set(ids);
  return PRESETS.find((p) => p.match.every((id) => set.has(id))) || null;
}

module.exports = { bbox, unionBox, jointBetween, measureLeg, measureArm, measureRig, findPreset, PRESETS, roundDeep };
