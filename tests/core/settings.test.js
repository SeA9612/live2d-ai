'use strict';
// 설정 손상 복구 시험 (B-04)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function fresh(base) {
  process.env.LIVE2D_AI_BASE = base;
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}core${path.sep}`)) delete require.cache[k];
  return require('../../app/main/core/settings');
}

test('BOM이 붙은 설정 파일도 읽는다', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'set-bom-'));
  fs.mkdirSync(path.join(base, '설정'));
  fs.writeFileSync(path.join(base, '설정', 'settings.json'), '﻿{"mic.enabled": false, "window.scale": 1.5}');
  const s = fresh(base);
  s.load();
  assert.strictEqual(s.get('mic.enabled'), false);
  assert.strictEqual(s.get('window.scale'), 1.5);
  assert.strictEqual(s.getLoadProblem(), null);
});

test('손상되고 .bak도 없으면 마이크·음성을 끈 채 시작하고 알린다', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'set-bad-'));
  fs.mkdirSync(path.join(base, '설정'));
  fs.writeFileSync(path.join(base, '설정', 'settings.json'), '{"mic.enabled": fa');
  const s = fresh(base);
  s.load();
  assert.strictEqual(s.get('mic.enabled'), false);
  assert.strictEqual(s.get('voice.outputEnabled'), false);
  assert.match(s.getLoadProblem(), /손상/);
  assert.ok(fs.existsSync(path.join(base, '설정', 'settings.json.corrupt')));
});

test('처음 실행(파일 없음)은 기본값이고 문제로 보지 않는다', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'set-new-'));
  const s = fresh(base);
  s.load();
  assert.strictEqual(s.get('mic.enabled'), true);
  assert.strictEqual(s.getLoadProblem(), null);
});

test('내용이 null인 설정 파일도 손상으로 보고 안전하게 시작한다 (M-03)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'set-null-'));
  fs.mkdirSync(path.join(base, '설정'));
  fs.writeFileSync(path.join(base, '설정', 'settings.json'), 'null');
  const s = fresh(base);
  assert.doesNotThrow(() => s.load());
  assert.strictEqual(s.get('mic.enabled'), false);
  assert.match(s.getLoadProblem(), /손상/);
});
