'use strict';
// 외형·움직임·표정 가져오기. 원본 폴더는 읽기만 하고, parts/ 아래로 필요한 파일만 복사한다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const M = require('./manifest');
const rig = require('./rig');
const { measureMoc } = require('./core-node');

const DIR_APPEARANCE = '외형';
const DIR_MOTION = '움직임';
const DIR_EXPRESSION = '표정';
const ASSETS = path.join(__dirname, 'assets');

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); }
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function copy(src, dst) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }

function findModel3(srcDir) {
  if (!fs.existsSync(srcDir)) throw new Error(`원본 폴더가 없습니다: ${srcDir}`);
  const f = fs.readdirSync(srcDir).find((n) => n.toLowerCase().endsWith('.model3.json'));
  if (!f) throw new Error('model3.json을 찾지 못했습니다');
  return path.join(srcDir, f);
}

function safeId(s) { return String(s || '').trim().replace(/[^\w.-]+/g, '_').slice(0, 64) || 'model'; }

// ───── 외형 ─────
async function importAppearance({ srcDir, id, name, partsDir, vendorDir, license }) {
  const model3File = findModel3(srcDir);
  const m3 = readJson(model3File);
  const refs = M.model3References(m3);
  const fr = m3.FileReferences;
  const errors = [];
  for (const p of refs.appearance) {
    if (!M.isSafeRelPath(p)) errors.push(`안전하지 않은 경로: ${p}`);
    else if (!fs.existsSync(path.join(srcDir, p))) errors.push(`파일 없음: ${p}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));

  const mocBuf = fs.readFileSync(path.join(srcDir, fr.Moc));
  const head = M.checkMocHeader(mocBuf);
  if (!head.ok) throw new Error(head.error);
  const texInfo = [];
  for (const t of fr.Textures) {
    const r = M.checkPng(fs.readFileSync(path.join(srcDir, t)));
    if (!r.ok) throw new Error(`${t}: ${r.error}`);
    texInfo.push({ path: t, width: r.width, height: r.height });
  }

  const appId = safeId(id || path.basename(model3File, '.model3.json'));
  const dest = path.join(partsDir, DIR_APPEARANCE, appId);
  fs.mkdirSync(dest, { recursive: true });
  for (const p of refs.appearance) copy(path.join(srcDir, p), path.join(dest, p));
  const model3Name = path.basename(model3File);
  writeJson(path.join(dest, model3Name), M.stripModel3(m3));

  // Core로 측정(없으면 생략: 기준점은 렌더러가 로드 때 다시 잰다)
  let measured = null, parameters = [], parts = [], canvas = null, preset = null, coreErr = null;
  try {
    const m = await measureMoc(vendorDir, path.join(dest, fr.Moc));
    if (m) {
      parameters = m.parameters;
      parts = m.parts;
      canvas = m.canvas;
      preset = rig.findPreset(m.drawables.map((d) => d.id));
      measured = rig.measureRig(m.drawables, preset ? preset.rig : null);
    }
  } catch (err) { coreErr = err.message; }
  if (coreErr) throw new Error(`moc3 계산 실패: ${coreErr}`);
  // Core를 못 찾으면 cdi3.json에서 파라미터·파츠 id를 읽는다(값 범위는 모름).
  // 파라미터 목록이 비면 호환 검사가 모든 모션을 꺼 버리므로 반드시 채운다.
  if (!parameters.length && fr.DisplayInfo) {
    try {
      const cdi = readJson(path.join(dest, fr.DisplayInfo));
      parameters = (cdi.Parameters || []).map((p) => ({ id: p.Id, min: null, max: null, default: null }));
      parts = (cdi.Parts || []).map((p) => p.Id);
    } catch { /* cdi3 없음 */ }
  }

  const man = M.buildAppearanceManifest({
    id: appId, name: name || appId, source: srcDir, license: license || null,
    model3: model3Name, moc: fr.Moc, mocVersion: head.version, mocSha256: sha256(mocBuf),
    textures: fr.Textures, displayInfo: fr.DisplayInfo || null,
    canvas, parameters, parts, preset, measured, hitAreas: m3.HitAreas,
  });
  man.textureInfo = texInfo;
  man.measuredBy = measured ? 'core' : null; // null이면 Core를 찾았을 때 다시 잰다(렌더러도 로드 때 직접 잰다)
  writeJson(path.join(dest, 'appearance.json'), man);
  return man;
}

// ───── 움직임 ─────
// 원본(Live2D 제공) 파일은 origin/ 에, 우리가 만든 파일은 ours/ 에 둔다(origin/은 git 제외)
const HIYORI_MOTIONS = {
  'hiyori_m01.motion3.json': { id: 'idle_look', tags: ['idle.variant'] },
  'hiyori_m02.motion3.json': { id: 'idle_talk', tags: ['talk.variant'] },
  'hiyori_m03.motion3.json': { id: 'leg_swap', tags: ['react.click.legs'] },
  'hiyori_m04.motion3.json': { id: 'sulk', tags: ['sulk'] },
  'hiyori_m05.motion3.json': { id: 'idle_wide', tags: ['idle.variant'] },
  'hiyori_m06.motion3.json': { id: 'arms_b_gesture', tags: ['cheer'] },
  'hiyori_m07.motion3.json': { id: 'tap_surprise', tags: ['react.surprise'] },
  'hiyori_m08.motion3.json': { id: 'arms_b_smile', tags: ['happy'] },
  'hiyori_m09.motion3.json': { id: 'tap_body', tags: ['react.click.body'] },
  'hiyori_m10.motion3.json': { id: 'flick_body', tags: ['react.click.legs.alt'] },
};
const GROUP_TAGS = { idle: ['idle.variant'], tap: ['react.click.head'], tapbody: ['react.click.body'], 'tap@body': ['react.click.body'], flick: ['misc'], flickdown: ['sulk'], flickup: ['cheer'], 'flick@body': ['react.click.legs'] };

function curveTargets(file) {
  try { return M.motionCurveTargets(readJson(file)); } catch { return null; }
}

function importMotionSet({ srcDir, id, appearanceId, partsDir, withOurs = true }) {
  const model3File = findModel3(srcDir);
  const m3 = readJson(model3File);
  const refs = M.model3References(m3);
  const setId = safeId(id);
  const dest = path.join(partsDir, DIR_MOTION, setId);
  fs.mkdirSync(path.join(dest, 'origin'), { recursive: true });
  const motions = [];
  const used = new Set();
  for (const r of refs.motions) {
    if (!M.isSafeRelPath(r.file)) continue;
    const src = path.join(srcDir, r.file);
    if (!fs.existsSync(src)) continue;
    const base = path.basename(r.file);
    copy(src, path.join(dest, 'origin', base));
    const known = HIYORI_MOTIONS[base];
    let mid = known ? known.id : safeId(`${r.group}_${r.index}`).toLowerCase();
    while (used.has(mid)) mid += '_';
    used.add(mid);
    const tg = curveTargets(src) || { params: [], parts: [] };
    motions.push({
      id: mid, file: `origin/${base}`, origin: 'live2d',
      tags: known ? known.tags : (GROUP_TAGS[r.group.toLowerCase()] || ['misc']),
      requires: tg.params.filter((p) => /Angle|Arm|Hand/.test(p)).slice(0, 8),
      fadeIn: r.fadeIn != null ? r.fadeIn : 0.4, fadeOut: r.fadeOut != null ? r.fadeOut : 0.4, priority: 3, overrides: 'all',
    });
  }
  let physicsParams = null, poseParts = null, physics = null, pose = null;
  if (refs.physics && M.isSafeRelPath(refs.physics) && fs.existsSync(path.join(srcDir, refs.physics))) {
    physics = `origin/${path.basename(refs.physics)}`;
    copy(path.join(srcDir, refs.physics), path.join(dest, physics));
    try {
      const pj = readJson(path.join(srcDir, refs.physics));
      const s = new Set();
      for (const set of pj.PhysicsSettings || []) {
        for (const i of set.Input || []) s.add(i.Source.Id);
        for (const o of set.Output || []) s.add(o.Destination.Id);
      }
      physicsParams = [...s];
    } catch { /* 형식 오류는 렌더러에서 다시 걸러짐 */ }
  }
  if (refs.pose && M.isSafeRelPath(refs.pose) && fs.existsSync(path.join(srcDir, refs.pose))) {
    pose = `origin/${path.basename(refs.pose)}`;
    copy(path.join(srcDir, refs.pose), path.join(dest, pose));
    try {
      const pj = readJson(path.join(srcDir, refs.pose));
      poseParts = (pj.Groups || []).flat().map((g) => g.Id);
    } catch { /* 무시 */ }
  }

  // 우리가 작성한 모션(히요리용)
  const tpl = withOurs ? readJson(path.join(ASSETS, 'hiyori_pro.motionset.json')) : { motions: [], stateMap: {} };
  for (const m of tpl.motions) {
    if (m.file) copy(path.join(ASSETS, 'motions', path.basename(m.file)), path.join(dest, m.file));
    motions.push(m);
  }
  const ids = new Set(motions.map((m) => m.id));
  const stateMap = {};
  for (const [k, list] of Object.entries(tpl.stateMap || {})) stateMap[k] = list.filter((x) => ids.has(x));

  const ms = {
    schema: M.MOTIONSET_SCHEMA,
    id: setId,
    name: tpl.name || setId,
    importedAt: new Date().toISOString(),
    source: srcDir,
    targetAppearance: appearanceId ? [appearanceId] : [],
    physics, pose, physicsParams, poseParts,
    lipsync: { param: 'ParamMouthOpenY', formParam: 'ParamMouthForm', gain: 1.0 },
    motions,
    stateMap,
    transitions: tpl.transitions || [],
  };
  const errs = M.validateMotionSet(ms);
  if (errs.length) throw new Error(errs.join('\n'));
  writeJson(path.join(dest, 'motionset.json'), ms);
  return ms;
}

// ───── 표정 ─────
function importExpressions({ id, partsDir, srcDir }) {
  const setId = safeId(id);
  const dest = path.join(partsDir, DIR_EXPRESSION, setId);
  let doc = readJson(path.join(ASSETS, 'hiyori_pro.expressions.json'));
  doc = { ...doc, id: setId };
  // 원본에 exp3.json이 있으면 이름 그대로 더한다(Blend 값 호환)
  if (srcDir) {
    try {
      const m3 = readJson(findModel3(srcDir));
      for (const e of M.model3References(m3).expressions) {
        if (!M.isSafeRelPath(e.file)) continue;
        const ex = readJson(path.join(srcDir, e.file));
        doc.expressions.push({ name: e.name, fadeIn: ex.FadeInTime || 0.3, fadeOut: ex.FadeOutTime || 0.3,
          params: (ex.Parameters || []).map((p) => ({ id: p.Id, value: p.Value, blend: p.Blend === 'Add' ? 'Add' : p.Blend === 'Multiply' ? 'Multiply' : 'Overwrite' })) });
      }
    } catch { /* 원본 표정 없음 */ }
  }
  writeJson(path.join(dest, 'expressions.json'), doc);
  return doc;
}

module.exports = { importAppearance, importMotionSet, importExpressions, findModel3, DIR_APPEARANCE, DIR_MOTION, DIR_EXPRESSION, readJson, writeJson };
