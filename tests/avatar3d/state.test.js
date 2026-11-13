'use strict';
// 3D 캐릭터 6단계(상태·동작) 시험. 실행: node --test tests/avatar3d/
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { attachState } = require('../../app/main/avatar3d/state');

function setup({ connected = true } = {}) {
  const bus = new EventEmitter();
  bus.emitEvent = (type, payload = {}) => { bus.emit(type, { type, ...payload }); };
  const sent = [];
  const st = { connected };
  const bridge = { status: () => ({ connected: st.connected }), send: (t, p) => { sent.push({ t, ...p }); return st.connected; } };
  attachState({ bus, bridge });
  return { bus, sent, st };
}

test('상태가 바뀔 때만 state를 보낸다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.state', { state: 'thinking', turnId: 1 });
  bus.emitEvent('char.state', { state: 'thinking', turnId: 1 });
  bus.emitEvent('char.state', { state: 'speaking', turnId: 1 });
  assert.deepStrictEqual(sent, [{ t: 'state', state: 'thinking' }, { t: 'state', state: 'speaking' }]);
});

test('모르는 상태는 보내지 않는다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.state', { state: 'dancing' });
  assert.strictEqual(sent.length, 0);
});

test('다시 연결되면 같은 상태도 다시 보낸다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.state', { state: 'idle' });
  bus.emitEvent('avatar3d.status', { connected: false });
  bus.emitEvent('char.state', { state: 'idle' });
  assert.strictEqual(sent.filter((m) => m.t === 'state').length, 2);
});

test('동작은 motion으로 보내고, none이나 이상한 이름은 거른다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('char.motion', { tag: 'nod', priority: 2 });
  bus.emitEvent('char.motion', { tag: 'none' });
  bus.emitEvent('char.motion', { tag: '../evil' });
  assert.deepStrictEqual(sent, [{ t: 'motion', tag: 'nod' }]);
});

test('연결되어 있지 않으면 보내지 않는다', () => {
  const { bus, sent } = setup({ connected: false });
  bus.emitEvent('char.state', { state: 'thinking' });
  bus.emitEvent('char.motion', { tag: 'nod' });
  assert.strictEqual(sent.length, 0);
});
