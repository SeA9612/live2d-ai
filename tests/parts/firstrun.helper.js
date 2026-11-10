'use strict';
// 첫 실행/두 번째 실행 회귀 시험 도우미: 임시 실행 폴더에서 parts 모듈을 실제로 초기화한다.
// 회귀 대상(2026-11-11 통합 발견): 첫 실행 때 parts.load의 motionSet이 비어 "모션 0"·물리·포즈 누락.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = process.env.LIVE2D_AI_MODEL_SRC || path.resolve(ROOT, '..', '자료', '모델', 'hiyori_ko', 'hiyori_pro', 'runtime');

function makeCtx(base) {
  const bus = new EventEmitter();
  const events = [];
  bus.emitEvent = (type, payload = {}) => { const ev = { type, ts: Date.now(), ...payload }; events.push(ev); bus.emit(type, ev); bus.emit('*', ev); return ev; };
  const values = { 'parts.appearance': 'hiyori_pro', 'parts.motionSet': 'hiyori_pro_basic' };
  const settings = { get: (k) => values[k], set: (k, v) => { values[k] = v; bus.emitEvent('settings.changed', { key: k, value: v }); return true; } };
  const handlers = new Map();
  const ipc = { handle: (n, fn) => handlers.set(n, fn) };
  const paths = {
    baseDir: () => base, settingsDir: () => path.join(base, '설정'),
    partsDir: () => path.join(base, 'parts'), vendorDir: () => path.join(base, 'vendor'), // 임시 폴더엔 Core 없음
  };
  return { ctx: { bus, settings, ipc, paths, modules: {} }, events, handlers };
}

// 한 번 "실행": 렌더러 준비 알림을 등록 완료 전에 보내 경쟁 상황도 만든다
async function runOnce(base) {
  process.env.L2D_NO_AUTOBUILD = '1';
  process.env.LIVE2D_AI_MODEL_SRC = SRC;
  delete require.cache[require.resolve('../../app/main/parts')];
  const parts = require('../../app/main/parts');
  const { ctx, events, handlers } = makeCtx(base);
  const mod = parts.init(ctx);
  ctx.bus.emitEvent('renderer.ready', { windowRole: 'character' });
  const early = handlers.get('parts.loadInfo')({});
  await mod.ready;
  const info = await early;
  return { info, loads: events.filter((e) => e.type === 'parts.load'), handlers, ctx, events, mod };
}

function tmpBase() { return fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-firstrun-')); }

module.exports = { runOnce, tmpBase, SRC };
