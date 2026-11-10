'use strict';
// 개별 동작·표정 등록소(카테고리 2: "각 동작을 독립적으로 등록·교체할 수 있고 필요하면 세트로 조합").
// 위치: parts/움직임/_개별/  ─ registry.json(목록) + <id>.motion3.json / <id>.exp3.json(원본 복사본).
// 어떤 태그(wave, nod, think, listening …)나 표정 이름(joy …)에 개별 항목을 "배정"하면 움직임 묶음의 것 대신 쓴다.
// 배정 정보는 설정/parts.json의 overrides에 두고, 조합 저장에도 함께 들어간다(index.js).
const fs = require('fs');
const path = require('path');
const M = require('./manifest');

const DIR_SINGLE = '_개별';
const SCHEMA = 'l2d-single/1';
const TAG_RE = /^[a-z][\w.-]{0,40}$/i;
const ID_RE = /^[\w.-]{1,48}$/;

// 렌더러가 절차적(정점 변형)으로 그리는 자세. 개별 모션은 "완전 호환"일 때만 배정할 수 있고,
// 그때도 다리·몸 정점 변형은 그대로 두고 그 자세에 들어갈 때 함께 재생한다(상체·표정 보조).
const PROCEDURAL_TAGS = ['walk', 'sit', 'sitFloor', 'lean', 'drag'];
// 설정 화면에 보여 줄 대표 태그(그 밖의 태그도 형식만 맞으면 쓸 수 있음)
const KNOWN_TAGS = ['wave', 'greet', 'point', 'nod', 'tilt', 'shake', 'think', 'cheer', 'happy', 'sulk',
  'idle.variant', 'talk.variant', 'listening', 'thinking', 'speaking', 'working', 'done', 'error',
  'react.click.head', 'react.click.body', 'react.click.legs', ...PROCEDURAL_TAGS];
const EXPRESSION_NAMES = ['neutral', 'joy', 'surprise', 'worry', 'regret', 'shy', 'angry', 'wink'];

function kindOfFile(f) {
  const n = String(f || '').toLowerCase();
  if (n.endsWith('.motion3.json')) return 'motion';
  if (n.endsWith('.exp3.json')) return 'expression';
  return null;
}

function safeId(s) {
  const id = String(s || '').replace(/\.(motion3|exp3)\.json$/i, '').replace(/[^\w.-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 48);
  return ID_RE.test(id) ? id : null;
}

// motion3.json 형식 검사(Cubism 공식 형식의 필수 부분)
function validateMotion3(j) {
  const errors = [];
  if (!j || typeof j !== 'object') return ['JSON 객체가 아님'];
  if (typeof j.Version !== 'number') errors.push('Version 없음');
  if (!j.Meta || !(j.Meta.Duration > 0)) errors.push('Meta.Duration 없음');
  if (!Array.isArray(j.Curves) || !j.Curves.length) errors.push('Curves(곡선)가 없음');
  for (const c of j.Curves || []) {
    if (!c || !['Parameter', 'PartOpacity', 'Model'].includes(c.Target) || typeof c.Id !== 'string' || !Array.isArray(c.Segments) || c.Segments.length < 2
      || !c.Segments.every((x) => typeof x === 'number' && Number.isFinite(x))) { errors.push(`잘못된 곡선: ${c && c.Id}`); break; }
  }
  return errors;
}

function validateExp3(j) {
  const errors = [];
  if (!j || typeof j !== 'object') return ['JSON 객체가 아님'];
  if (j.Type && j.Type !== 'Live2D Expression') errors.push(`Type이 Live2D Expression이 아님(${j.Type})`);
  if (!Array.isArray(j.Parameters)) errors.push('Parameters 없음');
  for (const p of j.Parameters || []) {
    if (!p || typeof p.Id !== 'string' || typeof p.Value !== 'number') { errors.push('잘못된 파라미터 항목'); break; }
    if (p.Blend && !['Add', 'Multiply', 'Overwrite'].includes(p.Blend)) { errors.push(`Blend 값 오류: ${p.Blend}`); break; }
  }
  return errors;
}

// exp3 → 우리 expressions.json 항목
function exp3ToExpression(name, j) {
  return {
    name, fadeIn: j.FadeInTime != null ? j.FadeInTime : 0.3, fadeOut: j.FadeOutTime != null ? j.FadeOutTime : 0.3,
    params: (j.Parameters || []).map((p) => ({ id: p.Id, value: p.Value, blend: p.Blend === 'Add' ? 'Add' : p.Blend === 'Multiply' ? 'Multiply' : 'Overwrite' })),
  };
}

// 선택한 외형과의 호환: full(모든 대상 있음) | partial(일부 없음, 그 곡선만 무시) | incompatible(30% 넘게 없음) | unknown(외형 파라미터 목록 없음)
function compatOf(item, appearance) {
  if (!appearance) return { level: 'unknown', missing: [], reason: '외형이 선택되지 않음' };
  const params = new Set((appearance.parameters || []).map((p) => p.id));
  const parts = new Set(appearance.parts || []);
  if (!params.size) return { level: 'unknown', missing: [], reason: '외형 파라미터 목록 없음' };
  const tp = item.targets || { params: [], parts: [] };
  const missing = [...tp.params.filter((id) => !params.has(id)), ...(parts.size ? tp.parts.filter((id) => !parts.has(id)) : [])];
  const total = tp.params.length + (parts.size ? tp.parts.length : 0);
  if (!total) return { level: 'incompatible', missing, reason: '움직이는 대상이 없음' };
  if (!missing.length) return { level: 'full', missing };
  if (missing.length / total > 0.3) return { level: 'incompatible', missing, reason: `대상 ${missing.length}/${total}개 없음` };
  return { level: 'partial', missing, reason: `없는 대상 ${missing.length}개는 무시` };
}

function createSingleStore({ partsDir }) {
  const dir = path.join(partsDir, '움직임', DIR_SINGLE);
  const regFile = path.join(dir, 'registry.json');

  function readReg() {
    try {
      const j = JSON.parse(fs.readFileSync(regFile, 'utf8').replace(/^﻿/, ''));
      return { schema: SCHEMA, items: Array.isArray(j.items) ? j.items.filter((x) => x && ID_RE.test(x.id) && M.isSafeRelPath(x.file || '')) : [] };
    } catch { return { schema: SCHEMA, items: [] }; }
  }
  function writeReg(reg) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${regFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
    fs.renameSync(tmp, regFile);
  }

  const list = () => readReg().items.filter((x) => fs.existsSync(path.join(dir, x.file)));
  const get = (id) => list().find((x) => x.id === id) || null;
  const fileOf = (item) => path.join(dir, item.file);

  // srcFile을 검사해 복사·등록. 같은 id면 교체.
  function importFile({ srcFile, id, name, tags, exprName } = {}) {
    const kind = kindOfFile(srcFile);
    if (!kind) return { ok: false, message: '.motion3.json 또는 .exp3.json 파일만 등록할 수 있어요' };
    let j;
    try { j = JSON.parse(fs.readFileSync(srcFile, 'utf8').replace(/^﻿/, '')); } catch (err) { return { ok: false, message: `파일을 읽지 못했어요: ${err.message}` }; }
    const errors = kind === 'motion' ? validateMotion3(j) : validateExp3(j);
    if (errors.length) return { ok: false, message: `형식이 맞지 않아요: ${errors.join(', ')}` };
    const iid = safeId(id || path.basename(srcFile));
    if (!iid) return { ok: false, message: '이름(id)을 영문·숫자로 정해 주세요' };
    const item = { id: iid, kind, name: String(name || iid).slice(0, 60), importedAt: new Date().toISOString(), source: path.basename(srcFile) };
    if (kind === 'motion') {
      const tg = [...new Set((Array.isArray(tags) ? tags : String(tags || '').split(/[,\s]+/)).map((t) => String(t).trim()).filter(Boolean))];
      if (!tg.length) return { ok: false, message: '어떤 동작(태그)에 쓸지 하나 이상 정해 주세요. 예: wave, nod' };
      const bad = tg.filter((t) => !TAG_RE.test(t));
      if (bad.length) return { ok: false, message: `태그 형식이 잘못됐어요: ${bad.join(', ')}` };
      item.tags = tg;
      item.targets = M.motionCurveTargets(j);
      item.duration = j.Meta.Duration;
      item.loop = !!j.Meta.Loop;
      item.file = `${iid}.motion3.json`;
    } else {
      const en = String(exprName || iid).trim();
      if (!TAG_RE.test(en)) return { ok: false, message: '표정 이름 형식이 잘못됐어요(영문·숫자)' };
      item.exprName = en;
      item.targets = { params: (j.Parameters || []).map((p) => p.Id), parts: [] };
      item.file = `${iid}.exp3.json`;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(srcFile, path.join(dir, item.file));
    const reg = readReg();
    const prev = reg.items.findIndex((x) => x.id === iid);
    if (prev >= 0) {
      const old = reg.items[prev];
      if (old.file !== item.file) fs.rmSync(path.join(dir, old.file), { force: true });
      reg.items[prev] = item;
    } else reg.items.push(item);
    writeReg(reg);
    return { ok: true, id: iid, replaced: prev >= 0, item };
  }

  function remove(id) {
    const reg = readReg();
    const i = reg.items.findIndex((x) => x.id === id);
    if (i < 0) return { ok: false, message: '그런 개별 항목이 없어요' };
    fs.rmSync(path.join(dir, reg.items[i].file), { force: true });
    reg.items.splice(i, 1);
    writeReg(reg);
    return { ok: true, id };
  }

  function readExpression(item) {
    try { return exp3ToExpression(item.exprName, JSON.parse(fs.readFileSync(fileOf(item), 'utf8').replace(/^﻿/, ''))); } catch { return null; }
  }

  return { dir, list, get, fileOf, importFile, remove, readExpression };
}

// 배정 정리: { tags: {tag: id}, expressions: {name: id} } 형식만 남긴다
function sanitizeOverrides(o) {
  const out = { tags: {}, expressions: {} };
  for (const k of ['tags', 'expressions']) {
    const src = o && typeof o[k] === 'object' && o[k] ? o[k] : {};
    for (const [t, id] of Object.entries(src)) if (TAG_RE.test(t) && typeof id === 'string' && ID_RE.test(id)) out[k][t] = id;
  }
  return out;
}

// 움직임 묶음 정보에 배정을 합친다(렌더러가 받는 parts.load용).
// motionSet: {id, dir, manifest}|null. 반환: 새 motionSet(배정한 태그의 stateMap을 개별 모션으로 바꿈)
function mergeMotionOverrides(motionSet, overrides, store, appearance) {
  const tags = Object.entries((overrides && overrides.tags) || {});
  if (!tags.length) return { motionSet, applied: [], skipped: [] };
  const base = motionSet ? { ...motionSet, manifest: { ...motionSet.manifest } }
    : { id: DIR_SINGLE, dir: store.dir, manifest: { schema: M.MOTIONSET_SCHEMA, id: DIR_SINGLE, name: '개별 동작', motions: [], stateMap: {} } };
  const mm = base.manifest;
  mm.motions = [...(mm.motions || [])];
  mm.stateMap = { ...(mm.stateMap || {}) };
  mm.userTags = [];
  const applied = [], skipped = [];
  for (const [tag, id] of tags) {
    const item = store.get(id);
    if (!item || item.kind !== 'motion') { skipped.push({ tag, id, reason: '없는 개별 동작' }); continue; }
    const c = compatOf(item, appearance);
    if (c.level === 'incompatible') { skipped.push({ tag, id, reason: `호환 안 됨(${c.reason})` }); continue; }
    if (PROCEDURAL_TAGS.includes(tag) && c.level !== 'full') { skipped.push({ tag, id, reason: '절차적 자세는 완전 호환 모션만' }); continue; }
    const mid = `user:${item.id}`;
    if (!mm.motions.some((m) => m.id === mid)) {
      mm.motions.push({ id: mid, file: item.file, absFile: store.fileOf(item), origin: 'user', tags: item.tags, loop: !!item.loop && PROCEDURAL_TAGS.includes(tag), fadeIn: 0.3, fadeOut: 0.3, priority: 3 });
    }
    mm.stateMap[tag] = [mid];
    mm.userTags.push(tag);
    applied.push({ tag, id, level: c.level });
  }
  return { motionSet: base, applied, skipped };
}

function mergeExpressionOverrides(expressions, overrides, store) {
  const ex = Object.entries((overrides && overrides.expressions) || {});
  if (!ex.length) return { expressions, applied: [] };
  const doc = { ...(expressions || { schema: M.EXPRESSIONS_SCHEMA, id: DIR_SINGLE }), expressions: [...((expressions && expressions.expressions) || [])] };
  const applied = [];
  for (const [name, id] of ex) {
    const item = store.get(id);
    if (!item || item.kind !== 'expression') continue;
    const e = store.readExpression(item);
    if (!e) continue;
    e.name = name;
    const i = doc.expressions.findIndex((x) => x.name === name);
    if (i >= 0) doc.expressions[i] = e; else doc.expressions.push(e);
    applied.push({ name, id });
  }
  return { expressions: doc, applied };
}

module.exports = {
  createSingleStore, sanitizeOverrides, mergeMotionOverrides, mergeExpressionOverrides, compatOf,
  validateMotion3, validateExp3, exp3ToExpression, kindOfFile, safeId,
  DIR_SINGLE, PROCEDURAL_TAGS, KNOWN_TAGS, EXPRESSION_NAMES,
};
