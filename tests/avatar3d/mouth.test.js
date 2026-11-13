'use strict';
// 3D 캐릭터 3단계(입 모양) 시험. 실행: node --test tests/avatar3d/
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { attachMouth, KEEPALIVE_MS } = require('../../app/main/avatar3d/mouth');

function setup({ connected = true } = {}) {
  const bus = new EventEmitter();
  bus.emitEvent = (type, payload = {}) => { bus.emit(type, { type, ...payload }); };
  const sent = [];
  const clock = { t: 1000 };
  const bridge = { status: () => ({ connected }), send: (t, p) => { sent.push({ t, ...p }); return connected; } };
  attachMouth({ bus, bridge, now: () => clock.t });
  return { bus, sent, clock };
}

test('입 모양 값을 mouth로 보낸다', () => {
  const { bus, sent, clock } = setup();
  bus.emitEvent('tts.lip', { v: 0.42 });
  clock.t += 33;
  bus.emitEvent('tts.lip', { v: 0.8 });
  assert.deepStrictEqual(sent, [{ t: 'mouth', v: 0.42 }, { t: 'mouth', v: 0.8 }]);
});

test('범위를 0~1로 맞추고 잘못된 값은 버린다', () => {
  const { bus, sent, clock } = setup();
  bus.emitEvent('tts.lip', { v: 1.7 });
  clock.t += 33;
  bus.emitEvent('tts.lip', { v: -3 });
  clock.t += 33;
  bus.emitEvent('tts.lip', { v: 'abc' });
  bus.emitEvent('tts.lip', {});
  assert.deepStrictEqual(sent.map((m) => m.v), [1, 0]);
});

test('같은 값은 잠깐 동안 반복해서 보내지 않지만, 일정 간격으로는 다시 보낸다', () => {
  const { bus, sent, clock } = setup();
  bus.emitEvent('tts.lip', { v: 0 });
  clock.t += 33;
  bus.emitEvent('tts.lip', { v: 0 });
  assert.strictEqual(sent.length, 1);
  clock.t += KEEPALIVE_MS;
  bus.emitEvent('tts.lip', { v: 0 });
  assert.strictEqual(sent.length, 2);
});

test('재생이 끝나면 입을 닫는다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('tts.lip', { v: 0.6 });
  bus.emitEvent('tts.stopped', { reason: 'completed' });
  assert.deepStrictEqual(sent.at(-1), { t: 'mouth', v: 0 });
});

test('연결되어 있지 않으면 보내지 않는다', () => {
  const { bus, sent } = setup({ connected: false });
  bus.emitEvent('tts.lip', { v: 0.5 });
  bus.emitEvent('tts.stopped', {});
  assert.strictEqual(sent.length, 0);
});
