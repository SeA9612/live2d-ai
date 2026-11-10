'use strict';
// 외형·움직임·표정(+ 선택: 음성 엔진·목소리) 조합 저장(카테고리 12).
// 페르소나는 절대 담지 않는다: 현재 적용된 페르소나 하나만 유지하는 원칙(지시서 §5 카테고리 12·4).
// 저장 위치: parts/조합/<이름>.json. 허용 필드만 쓰고, 읽을 때도 허용 필드만 꺼낸다.
const fs = require('fs');
const path = require('path');
const { sanitizeOverrides } = require('./single');

const DIR_COMBO = '조합';
const SCHEMA = 'live2d-ai.combo/1';
const MAX_NAME = 40;
// 파일 이름에 쓸 수 없는 문자·Windows 예약 이름
const BAD_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

// 조합에 들어갈 수 있는 것만. persona·memory·llm 등은 받더라도 버린다.
function sanitize(input) {
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const out = {
    appearance: s(input && input.appearance),
    motionSet: s(input && input.motionSet),
    expressions: s(input && input.expressions),
  };
  const v = input && input.voice;
  if (v && typeof v === 'object' && (s(v.engine) || s(v.voiceId))) out.voice = { engine: s(v.engine), voiceId: s(v.voiceId) };
  // 개별 동작·표정 배정(태그 → 개별 항목 id). 비어 있으면 넣지 않는다
  const ov = sanitizeOverrides(input && input.overrides);
  if (Object.keys(ov.tags).length || Object.keys(ov.expressions).length) out.overrides = ov;
  return out;
}

function idFromName(name) {
  let id = String(name || '').replace(BAD_CHARS, '').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  if (id.length > MAX_NAME) id = id.slice(0, MAX_NAME).trim();
  if (!id || RESERVED.test(id)) return null;
  return id;
}

function createComboStore({ partsDir }) {
  const dir = path.join(partsDir, DIR_COMBO);
  const fileOf = (id) => path.join(dir, `${id}.json`);

  function read(id) {
    const safe = idFromName(id);
    if (!safe || safe !== id) return null;
    try {
      const j = JSON.parse(fs.readFileSync(fileOf(id), 'utf8').replace(/^﻿/, ''));
      if (!j || typeof j !== 'object') return null;
      return { id, name: typeof j.name === 'string' && j.name ? j.name : id, createdAt: j.createdAt || null, updatedAt: j.updatedAt || null, ...sanitize(j) };
    } catch { return null; }
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')); } catch { return []; }
    return names.map((f) => read(f.slice(0, -5))).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  }

  // data: { appearance, motionSet, expressions, voice? } — 같은 이름이 있으면 덮어쓴다
  function save(name, data) {
    const id = idFromName(name);
    if (!id) return { ok: false, message: '조합 이름을 확인해 주세요(빈 이름·특수문자만은 안 돼요)' };
    const clean = sanitize(data);
    if (!clean.appearance && !clean.motionSet) return { ok: false, message: '저장할 외형이나 움직임이 없어요' };
    const prev = read(id);
    const now = new Date().toISOString();
    const obj = { schema: SCHEMA, name: String(name).trim().slice(0, MAX_NAME), createdAt: (prev && prev.createdAt) || now, updatedAt: now, ...clean };
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${fileOf(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, fileOf(id));
    return { ok: true, id, overwritten: !!prev, combo: read(id) };
  }

  function remove(id) {
    const c = read(id);
    if (!c) return { ok: false, message: '그런 조합이 없어요' };
    fs.rmSync(fileOf(id), { force: true });
    return { ok: true, id };
  }

  return { dir, list, read, save, remove };
}

module.exports = { createComboStore, sanitize, idFromName, DIR_COMBO, SCHEMA };
