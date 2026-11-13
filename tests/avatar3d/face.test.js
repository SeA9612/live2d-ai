'use strict';
// 3D 캐릭터 4단계(표정) 시험. 실행: node --test tests/avatar3d/
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { attachFace, HOLD_MS } = require('../../app/main/avatar3d/face');

function setup({ connected = true } = {}) {
  const bus = new EventEmitter();
  bus.emitEvent = (type, payload = {}) => { bus.emit(type, { type, ...payload }); };
  const sent = [];
  const bridge = { status: () => ({ connected }), send: (t, p) => { sent.push({ t, ...p }); return connected; } };
  attachFace({ bus, bridge });
  return { bus, sent };
}

test('답변 감정을 face로 보낸다(기본 유지 8초)', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.expression', { name: 'joy', intensity: 0.8 });
  assert.deepStrictEqual(sent, [{ t: 'face', name: 'joy', intensity: 0.8, holdMs: HOLD_MS }]);
});

test('모르는 감정 이름은 보내지 않는다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.expression', { name: 'evil', intensity: 1 });
  bus.emitEvent('char.expression', {});
  assert.strictEqual(sent.length, 0);
});

test('강도는 0~1로 맞추고, 없으면 0.8', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.expression', { name: 'angry', intensity: 3 });
  bus.emitEvent('char.expression', { name: 'sad' });
  assert.strictEqual(sent[0].intensity, 1);
  assert.strictEqual(sent[1].intensity, 0.8);
});

test('연결되어 있지 않으면 보내지 않는다', () => {
  const { bus, sent } = setup({ connected: false });
  bus.emitEvent('char.expression', { name: 'joy', intensity: 1 });
  assert.strictEqual(sent.length, 0);
});
