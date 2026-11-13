'use strict';
// 3D 캐릭터 2단계(말풍선) 시험: 답변·알림·음성 재생 이벤트가 올바른 메시지로 바뀌는지 본다.
// 실행: node --test tests/avatar3d/
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { attachSpeech, readMs, NOTICE_MS, REACTION_MS } = require('../../app/main/avatar3d/speech');

function makeBus() {
  const bus = new EventEmitter();
  bus.currentTurn = 0;
  bus.emitEvent = (type, payload = {}) => { const ev = { type, ...payload }; bus.emit(type, ev); return ev; };
  bus.isStale = (t) => t !== undefined && t !== bus.currentTurn;
  return bus;
}

function setup({ connected = true, voiceOut = true } = {}) {
  const bus = makeBus();
  const sent = [];
  const state = { connected };
  const bridge = { status: () => ({ connected: state.connected }), send: (t, p) => { sent.push({ t, ...p }); return state.connected; } };
  const settings = { get: (k) => (k === 'voice.outputEnabled' ? voiceOut : undefined) };
  attachSpeech({ bus, settings, bridge });
  return { bus, sent, state };
}

test('답변 글은 say로, 끝은 say.hold로 보낸다', () => {
  const { bus, sent } = setup();
  bus.currentTurn = 3;
  bus.emitEvent('reply.text', { turnId: 3, text: '안녕! 반가워.', kind: 'reply' });
  bus.emitEvent('reply.end', { turnId: 3, reason: 'ok' });
  assert.deepStrictEqual(sent[0], { t: 'say', turnId: 3, text: '안녕! 반가워.', holdMs: readMs('안녕! 반가워.', true) });
  assert.deepStrictEqual(sent[1], { t: 'say.hold', holdMs: readMs('안녕! 반가워.', true) });
});

test('같은 차례의 글은 이어 붙이고, 새 차례는 바꾼다', () => {
  const { bus, sent } = setup();
  bus.currentTurn = 1;
  bus.emitEvent('reply.text', { turnId: 1, text: '첫 문장.' });
  bus.emitEvent('reply.text', { turnId: 1, text: '둘째 문장.' });
  assert.strictEqual(sent[1].text, '첫 문장. 둘째 문장.');
  bus.currentTurn = 2;
  bus.emitEvent('reply.text', { turnId: 2, text: '새 답.' });
  assert.strictEqual(sent[2].text, '새 답.');
});

test('오래된 차례의 글은 보내지 않는다', () => {
  const { bus, sent } = setup();
  bus.currentTurn = 5;
  bus.emitEvent('reply.text', { turnId: 4, text: '늦게 온 답' });
  assert.strictEqual(sent.length, 0);
});

test('취소되면 바로 닫는다', () => {
  const { bus, sent } = setup();
  bus.currentTurn = 1;
  bus.emitEvent('reply.text', { turnId: 1, text: '말하는 중' });
  bus.emitEvent('reply.end', { turnId: 1, reason: 'cancel' });
  assert.deepStrictEqual(sent.at(-1), { t: 'say.hide' });
});

test('음성 재생 시작·끝을 speaking으로 알린다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('tts.playing', { turnId: 1 });
  bus.emitEvent('tts.stopped', { turnId: 1, reason: 'completed' });
  assert.deepStrictEqual(sent, [{ t: 'speaking', on: true }, { t: 'speaking', on: false }]);
});

test('알림은 notice로 보낸다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('app.notice', { message: '타이머가 끝났어요.' });
  assert.deepStrictEqual(sent[0], { t: 'notice', text: '타이머가 끝났어요.', holdMs: NOTICE_MS });
});

test('부위 반응 대사는 짧은 말풍선으로도 보여 주고, 일반 음성은 보내지 않는다', () => {
  const { bus, sent } = setup();
  bus.emitEvent('tts.audio', { text: '헤헤.', reaction: true, preview: true });
  bus.emitEvent('tts.audio', { text: '보통 답변 음성', turnId: 1 });
  assert.deepStrictEqual(sent, [{ t: 'notice', text: '헤헤.', holdMs: REACTION_MS }]);
});

test('음성 출력이 꺼져 있으면 말풍선을 더 오래 보여 준다', () => {
  const { bus, sent } = setup({ voiceOut: false });
  bus.currentTurn = 1;
  bus.emitEvent('reply.text', { turnId: 1, text: '가나다' });
  assert.strictEqual(sent[0].holdMs, readMs('가나다', false));
  assert.ok(readMs('가나다', false) > readMs('가나다', true));
});

test('연결되어 있지 않으면 아무것도 보내지 않는다', () => {
  const { bus, sent } = setup({ connected: false });
  bus.currentTurn = 1;
  bus.emitEvent('reply.text', { turnId: 1, text: '안녕' });
  bus.emitEvent('app.notice', { message: '알림' });
  bus.emitEvent('tts.playing', {});
  assert.strictEqual(sent.length, 0);
});
