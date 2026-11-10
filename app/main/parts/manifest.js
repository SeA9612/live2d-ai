'use strict';
// 외형·움직임·표정 등록 형식(스키마) 처리. 파일을 읽지 않는 순수 함수만 둔다(테스트 대상).

const APPEARANCE_SCHEMA = 'l2d-appearance/1';
const MOTIONSET_SCHEMA = 'l2d-motionset/1';
const EXPRESSIONS_SCHEMA = 'l2d-expressions/1';

// moc3 헤더 버전 바이트 → 이름
const MOC_VERSIONS = { 1: '3.0', 2: '3.3', 3: '4.0', 4: '4.2', 5: '5.0', 6: '5.3' };
const MAX_MOC_VERSION = 6; // 5-r.5 Core 기준

// 표준 파라미터 id → 역할. 다른 모델도 Cubism 표준 이름이면 그대로 맞는다.
const PARAM_ROLES = {
  ParamAngleX: 'head.yaw', ParamAngleY: 'head.pitch', ParamAngleZ: 'head.roll',
  ParamBodyAngleX: 'body.yaw', ParamBodyAngleY: 'body.pitch', ParamBodyAngleZ: 'body.roll',
  ParamEyeLOpen: 'eye.l.open', ParamEyeROpen: 'eye.r.open',
  ParamEyeLSmile: 'eye.l.smile', ParamEyeRSmile: 'eye.r.smile',
  ParamEyeBallX: 'gaze.x', ParamEyeBallY: 'gaze.y',
  ParamBrowLY: 'brow.l.y', ParamBrowRY: 'brow.r.y', ParamBrowLX: 'brow.l.x', ParamBrowRX: 'brow.r.x',
  ParamBrowLAngle: 'brow.l.angle', ParamBrowRAngle: 'brow.r.angle', ParamBrowLForm: 'brow.l.form', ParamBrowRForm: 'brow.r.form',
  ParamMouthForm: 'mouth.form', ParamMouthOpenY: 'mouth.open',
  ParamCheek: 'cheek', ParamBreath: 'breath', ParamShoulder: 'shoulder',
  ParamLeg: 'leg.r.stance',
  ParamArmLA: 'arm.l.a', ParamArmRA: 'arm.r.a', ParamArmLB: 'arm.l.b', ParamArmRB: 'arm.r.b',
  ParamHandL: 'hand.l', ParamHandR: 'hand.r', ParamHandLB: 'hand.l.b', ParamHandRB: 'hand.r.b',
  ParamHairAhoge: 'hair.ahoge', ParamHairFront: 'phys.hair.front', ParamHairBack: 'phys.hair.back',
  ParamSkirt: 'phys.skirt', ParamSkirt2: 'phys.skirt2', ParamBustY: 'phys.bust',
};

// 기능(capability) → 필요한 역할
const CAPABILITY_ROLES = {
  blink: ['eye.l.open', 'eye.r.open'],
  wink: ['eye.l.open', 'eye.r.open'],
  gaze: ['gaze.x', 'gaze.y'],
  head: ['head.yaw', 'head.pitch', 'head.roll'],
  body: ['body.yaw', 'body.roll'],
  breath: ['breath'],
  shoulder: ['shoulder'],
  lipsync: ['mouth.open'],
  expression: ['mouth.form'],
  armA: ['arm.l.a', 'arm.r.a'],
  armB: ['arm.l.b', 'arm.r.b'],
};

// ───── model3.json ─────

// 외형 전용 model3.json: 움직임·물리·포즈·표정·립싱크 묶음 등은 뺀다
function stripModel3(m3) {
  if (!m3 || typeof m3 !== 'object' || !m3.FileReferences) throw new Error('model3.json 형식이 아님');
  const fr = m3.FileReferences;
  const out = {
    Version: m3.Version || 3,
    FileReferences: { Moc: fr.Moc, Textures: Array.isArray(fr.Textures) ? fr.Textures.slice() : [] },
  };
  if (fr.DisplayInfo) out.FileReferences.DisplayInfo = fr.DisplayInfo;
  // 눈 깜빡임 묶음은 "모델이 가진 사실"이라 남기고, 립싱크 등 나머지 묶음은 뺀다
  const groups = (m3.Groups || []).filter((g) => g && g.Name === 'EyeBlink');
  if (groups.length) out.Groups = groups;
  if (Array.isArray(m3.HitAreas) && m3.HitAreas.length) out.HitAreas = m3.HitAreas.map((h) => ({ Id: h.Id, Name: h.Name }));
  return out;
}

// model3.json이 참조하는 파일 목록(외형/움직임 구분)
function model3References(m3) {
  const fr = (m3 && m3.FileReferences) || {};
  const appearance = [fr.Moc, ...(fr.Textures || []), fr.DisplayInfo].filter(Boolean);
  const motions = [];
  for (const [group, list] of Object.entries(fr.Motions || {})) {
    (list || []).forEach((m, index) => { if (m && m.File) motions.push({ group, index, file: m.File, fadeIn: m.FadeInTime, fadeOut: m.FadeOutTime }); });
  }
  const expressions = (fr.Expressions || []).filter((e) => e && e.File).map((e) => ({ name: e.Name, file: e.File }));
  return { appearance, motions, expressions, physics: fr.Physics || null, pose: fr.Pose || null };
}

// ───── 파일 검사 ─────

function checkMocHeader(buf) {
  if (!buf || buf.length < 8) return { ok: false, error: 'moc3 파일이 너무 짧음' };
  const magic = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  if (magic !== 'MOC3') return { ok: false, error: `moc3 매직이 아님(${JSON.stringify(magic)})` };
  const version = buf[4];
  if (!MOC_VERSIONS[version]) return { ok: false, error: `알 수 없는 moc3 버전 ${version}` };
  if (version > MAX_MOC_VERSION) return { ok: false, error: `지원하지 않는 moc3 버전 ${MOC_VERSIONS[version]}`, version };
  return { ok: true, version, versionName: MOC_VERSIONS[version] };
}

// PNG 서명 + IHDR 크기
function checkPng(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!buf || buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return { ok: false, error: 'PNG 파일이 아님' };
  const width = (buf[16] << 24 | buf[17] << 16 | buf[18] << 8 | buf[19]) >>> 0;
  const height = (buf[20] << 24 | buf[21] << 16 | buf[22] << 8 | buf[23]) >>> 0;
  if (!width || !height || width > 16384 || height > 16384) return { ok: false, error: `텍스처 크기 이상(${width}x${height})` };
  return { ok: true, width, height };
}

// 경로가 패키지 폴더 밖을 가리키지 않는지(상대 경로만 허용)
function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p) return false;
  if (/^[a-zA-Z]:|^[\\/]/.test(p)) return false;
  return !p.split(/[\\/]/).some((s) => s === '..');
}

// ───── appearance.json ─────

function rolesFromParams(paramIds) {
  const roles = {};
  for (const id of paramIds) if (PARAM_ROLES[id]) roles[PARAM_ROLES[id]] = id;
  return roles;
}

function capabilitiesFor(roles, rig) {
  const caps = [];
  for (const [cap, need] of Object.entries(CAPABILITY_ROLES)) if (need.every((r) => roles[r])) caps.push(cap);
  if (rig && rig.legs && rig.legs.R && rig.legs.L) caps.push('walk.procedural', 'sit.procedural');
  if (rig && rig.arms && rig.arms.L && rig.arms.R) caps.push('lean.procedural', 'arm.procedural');
  return caps;
}

function buildAppearanceManifest(o) {
  const params = (o.parameters || []).map((p) => ({ ...p, role: PARAM_ROLES[p.id] || null }));
  const roles = rolesFromParams(params.map((p) => p.id));
  const preset = o.preset || null;
  const man = {
    schema: APPEARANCE_SCHEMA,
    id: o.id,
    name: o.name || o.id,
    importedAt: o.importedAt || new Date().toISOString(),
    source: o.source || null,
    license: o.license || null,
    model3: o.model3,
    files: {
      moc3: { path: o.moc, mocVersion: o.mocVersion || null, sha256: o.mocSha256 || null },
      textures: o.textures || [],
      displayInfo: o.displayInfo || null,
    },
    canvas: o.canvas || null,
    coordinate: 'core-units-yup',
    parameters: params,
    parts: o.parts || [],
    roles,
    hitRegions: (preset && preset.hitRegions) || defaultHitRegions(o.hitAreas),
    rig: (preset && preset.rig) || null,
    measured: o.measured || null,
    anchors: anchorsFromMeasure(o.measured),
    // 정점 변형 조정값(도구로 바꿀 수 있음). 각도는 도, 길이는 Core 단위
    tuning: o.tuning || defaultTuning(),
    capabilities: capabilitiesFor(roles, o.measured),
  };
  return man;
}

function defaultHitRegions(hitAreas) {
  const regions = [];
  for (const h of hitAreas || []) {
    const name = String(h.Name || '').toLowerCase();
    regions.push({ id: name.includes('head') ? 'head' : 'body', type: 'drawables', drawables: [h.Id], priority: name.includes('head') ? 3 : 1 });
  }
  return regions;
}

function anchorsFromMeasure(m) {
  if (!m) return null;
  const a = { feet: m.feet, seat: m.seat };
  if (m.leanElbow) a.leanElbow = m.leanElbow;
  if (m.head) a.headTop = [(m.head.minX + m.head.maxX) / 2, m.extent ? m.extent.maxY : m.head.maxY];
  if (m.head) a.headCenter = [(m.head.minX + m.head.maxX) / 2, (m.head.minY + m.head.maxY) / 2];
  return a;
}

function defaultTuning() {
  return {
    fit: { heightFrac: 0.72, feetFrac: 0.97 },
    walk: { duty: 0.6, baseHz: 1.7, minHz: 0.9, maxHz: 2.6, strideMin: 0.04, strideMax: 0.16, lift: 0.045, bob: 0.006, kneeLift: 14, turnAngleX: 14, turnBodyX: 6, armSwing: 5, startSec: 0.18, stopSec: 0.3 },
    sit: { thighScale: 0.5, thighSpread: 6, shinSwing: 6, shinHz: 0.35, bodyLean: 3, handsLap: 26, upperIn: 6 },
    floor: { thighScale: 0.3, shinScale: 0.42, thighSpread: 16, kneeIn: 12, upperIn: 4, handsLap: 22, bodyLean: 2, skirt: 0.6, swayHz: 0.22 },
    lean: { tilt: 7, upperOut: 52, foreUp: 118, legCross: 0.0, hipShift: 0.01 },
    drag: { flail: 14, legSwing: 10 },
  };
}

function validateAppearanceManifest(man) {
  const errors = [];
  if (!man || typeof man !== 'object') return ['appearance.json이 객체가 아님'];
  if (man.schema !== APPEARANCE_SCHEMA) errors.push(`schema가 ${APPEARANCE_SCHEMA}가 아님`);
  if (!man.id || !/^[\w.-]+$/.test(man.id)) errors.push('id가 비었거나 형식이 잘못됨');
  if (!man.model3 || !isSafeRelPath(man.model3)) errors.push('model3 경로가 잘못됨');
  const f = man.files || {};
  if (!f.moc3 || !isSafeRelPath(f.moc3.path)) errors.push('moc3 경로가 잘못됨');
  if (!Array.isArray(f.textures) || !f.textures.length) errors.push('텍스처가 없음');
  else f.textures.forEach((t, i) => { if (!isSafeRelPath(t)) errors.push(`텍스처 ${i} 경로가 잘못됨`); });
  if (!Array.isArray(man.parameters)) errors.push('parameters 목록이 없음');
  if (man.hitRegions && !Array.isArray(man.hitRegions)) errors.push('hitRegions 형식이 잘못됨');
  return errors;
}

// ───── motionset.json ─────

function validateMotionSet(ms) {
  const errors = [];
  if (!ms || typeof ms !== 'object') return ['motionset.json이 객체가 아님'];
  if (ms.schema !== MOTIONSET_SCHEMA) errors.push(`schema가 ${MOTIONSET_SCHEMA}가 아님`);
  if (!ms.id || !/^[\w.-]+$/.test(ms.id)) errors.push('id가 비었거나 형식이 잘못됨');
  if (!Array.isArray(ms.motions)) errors.push('motions 목록이 없음');
  const ids = new Set();
  for (const m of ms.motions || []) {
    if (!m.id) { errors.push('id 없는 모션'); continue; }
    if (ids.has(m.id)) errors.push(`모션 id 중복: ${m.id}`);
    ids.add(m.id);
    if (!m.file && !m.procedural) errors.push(`${m.id}: file 또는 procedural 필요`);
    if (m.file && !isSafeRelPath(m.file)) errors.push(`${m.id}: 파일 경로가 잘못됨`);
    if (!Array.isArray(m.tags) || !m.tags.length) errors.push(`${m.id}: tags 필요`);
  }
  for (const k of ['physics', 'pose']) if (ms[k] && !isSafeRelPath(ms[k])) errors.push(`${k} 경로가 잘못됨`);
  for (const [state, list] of Object.entries(ms.stateMap || {})) {
    for (const id of list) if (!ids.has(id)) errors.push(`stateMap.${state}: 없는 모션 ${id}`);
  }
  return errors;
}

// motion3.json 곡선이 건드리는 대상
function motionCurveTargets(m3) {
  const params = new Set(), parts = new Set();
  for (const c of (m3 && m3.Curves) || []) {
    if (c.Target === 'Parameter') params.add(c.Id);
    else if (c.Target === 'PartOpacity') parts.add(c.Id);
  }
  return { params: [...params], parts: [...parts] };
}

// motion3.json의 Meta 개수(곡선·세그먼트·점)를 곡선에서 다시 계산
function motion3Meta(curves) {
  let segs = 0, points = 0;
  for (const c of curves) {
    const s = c.Segments;
    points += 1;
    let i = 2;
    while (i < s.length) {
      const type = s[i];
      segs += 1;
      if (type === 1) { points += 3; i += 7; } else { points += 1; i += 3; }
    }
  }
  return { CurveCount: curves.length, TotalSegmentCount: segs, TotalPointCount: points };
}

// ───── 호환 검사 ─────
// appearance: appearance.json, motionSet: motionset.json, curves: { motionId: {params, parts} }
// 반환: { level: 'full'|'partial'|'needs-setup', score, motions:[{id, ok, missing[]}], disabled[], warnings[], supportedTags[] }
function checkCompatibility(appearance, motionSet, curves = {}, expressions = null) {
  const paramIds = new Set((appearance.parameters || []).map((p) => p.id));
  const partIds = new Set(appearance.parts || []);
  const caps = new Set(appearance.capabilities || []);
  const disabled = [], warnings = [], motions = [];
  const tags = new Set();
  let matched = 0, total = 0;
  // 파라미터·파츠 목록을 모르면(측정 실패) 그것만으로 모션을 끄지 않는다
  const knowParams = paramIds.size > 0, knowParts = partIds.size > 0;
  if (!knowParams) warnings.push('외형의 파라미터 목록이 없어 파라미터 검사를 건너뜀');

  for (const m of (motionSet && motionSet.motions) || []) {
    const missing = [];
    if (knowParams) for (const id of m.requires || []) if (!paramIds.has(id)) missing.push(id);
    // 정점 변형 기능(rig)은 렌더러가 로드 때 다시 판단하므로 여기서는 경고만
    for (const c of m.requiresCapability || []) if (!caps.has(c)) warnings.push(`${m.id}: 기능 ${c} 미확인(렌더러가 판단)`);
    const cv = curves[m.id] && (knowParams || knowParts) ? {
      params: knowParams ? curves[m.id].params : [], parts: knowParts ? curves[m.id].parts : [],
    } : null;
    let curveMissing = [];
    if (cv) {
      const all = [...cv.params, ...cv.parts];
      curveMissing = [...cv.params.filter((id) => !paramIds.has(id)), ...cv.parts.filter((id) => !partIds.has(id))];
      total += all.length;
      matched += all.length - curveMissing.length;
      if (all.length && curveMissing.length / all.length > 0.3) missing.push(`곡선 ${curveMissing.length}/${all.length}개 대상 없음`);
      else if (curveMissing.length) warnings.push(`${m.id}: 없는 대상 곡선 ${curveMissing.length}개는 무시`);
    } else if (m.file) {
      warnings.push(`${m.id}: 모션 파일을 읽지 못해 검사하지 못함`);
    } else {
      total += 1;
      if (!missing.length) matched += 1;
    }
    const ok = missing.length === 0;
    if (!ok) disabled.push({ id: m.id, reason: missing.join(', ') });
    else for (const t of m.tags || []) tags.add(t);
    motions.push({ id: m.id, ok, missing, ignoredCurves: curveMissing });
  }

  if (motionSet && motionSet.pose && !(appearance.parts || []).length) warnings.push('파츠 목록이 없어 pose 검사를 건너뜀');
  if (motionSet && motionSet.poseParts && knowParts) {
    const miss = motionSet.poseParts.filter((p) => !partIds.has(p));
    if (miss.length) { disabled.push({ id: 'pose', reason: `파츠 없음: ${miss.join(', ')}` }); }
  }
  if (motionSet && motionSet.physicsParams && knowParams) {
    const miss = motionSet.physicsParams.filter((p) => !paramIds.has(p));
    if (miss.length) warnings.push(`물리 입출력 파라미터 ${miss.length}개 없음(해당 묶음만 꺼짐)`);
  }

  // 표정: 파라미터 존재 비율
  const exprResult = [];
  if (expressions && Array.isArray(expressions.expressions)) {
    for (const e of expressions.expressions) {
      const ps = (e.params || []).map((p) => p.id);
      const miss = ps.filter((id) => !paramIds.has(id));
      exprResult.push({ name: e.name, ok: miss.length < ps.length || ps.length === 0, missing: miss });
      total += ps.length; matched += ps.length - miss.length;
    }
  }

  // 상태별 대체 규칙: 지원 모션이 없는 상태는 절차적 기본 동작
  const okIds = new Set(motions.filter((m) => m.ok).map((m) => m.id));
  const states = {};
  for (const [state, list] of Object.entries((motionSet && motionSet.stateMap) || {})) {
    states[state] = list.some((id) => okIds.has(id)) ? 'motion' : 'fallback';
  }

  const score = total ? matched / total : 0;
  const coreRolesOk = ['head.yaw', 'eye.l.open', 'mouth.open'].every((r) => (appearance.roles || {})[r]);
  let level;
  if (!coreRolesOk || score < 0.5) level = 'needs-setup';
  else if (score >= 0.95 && disabled.length === 0) level = 'full';
  else level = 'partial';
  return { level, score: Math.round(score * 1000) / 1000, motions, expressions: exprResult, disabled, warnings, supportedTags: [...tags].sort(), states };
}

module.exports = {
  APPEARANCE_SCHEMA, MOTIONSET_SCHEMA, EXPRESSIONS_SCHEMA, PARAM_ROLES, MOC_VERSIONS,
  stripModel3, model3References, checkMocHeader, checkPng, isSafeRelPath,
  rolesFromParams, capabilitiesFor, buildAppearanceManifest, validateAppearanceManifest, defaultTuning,
  validateMotionSet, motionCurveTargets, motion3Meta, checkCompatibility, anchorsFromMeasure,
};
