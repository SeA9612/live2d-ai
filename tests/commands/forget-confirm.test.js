'use strict';
// 잊어줘 확인 흐름 시험 (P-01: 간접 일치·후보 많음 → 바로 지우지 않고 확인)
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const commands = require('../../app/main/commands');

function setup(forgetImpl) {
  const bus = new EventEmitter();
  bus.emitEvent = (type, p = {}) => { bus.emit(type, { type, ...p }); };
  const v = { 'mic.enabled': true, 'character.name': '히요리' };
  const settings = { get: (k) => v[k], set: (k, x) => { v[k] = x; return true; } };
  const calls = [];
  const memory = {
    parseMemoryIntent: (t) => (/잊어/.test(t) ? { type: 'forget', content: t.replace(/\s*(은|는)?\s*잊어줘.*$/, '') } : null),
    forget: async (q, opt) => { calls.push({ q, opt }); return forgetImpl(q, opt); },
  };
  const api = commands.init({ bus, settings, modules: { memory } }, { now: () => 1000, setTimeout: () => 0, clearTimeout: () => {} });
  const say = (text) => api.tryHandle({ text, origin: 'user_chat', turnId: 1 });
  return { say, calls, api };
}

const CANDS = [{ id: 'a', text: '우리 집은 망원동 123이야' }, { id: 'b', text: '회사는 역삼동 45' }];

test('확인이 필요하면 후보를 보여 주고 지우지 않는다(답변은 기억에 저장 안 함)', async () => {
  const s = setup((q, opt) => (opt && opt.confirm ? { deleted: CANDS.filter((c) => opt.ids.includes(c.id)) } : { needConfirm: true, candidates: CANDS, deleted: [] }));
  const r = await s.say('주소 잊어줘');
  assert.equal(r.handled, true);
  assert.equal(r.noSave, true);
  assert.match(r.message, /1\) "우리 집은 망원동 123이야"/);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].opt, undefined);
});

test('번호로 고르면 그것만 잊는다', async () => {
  const s = setup((q, opt) => (opt && opt.confirm ? { deleted: CANDS.filter((c) => opt.ids.includes(c.id)) } : { needConfirm: true, candidates: CANDS, deleted: [] }));
  await s.say('주소 잊어줘');
  const r = await s.say('1번');
  assert.deepEqual(s.calls[1].opt, { confirm: true, ids: ['a'] });
  assert.match(r.message, /잊었어: "우리 집은 망원동 123이야"/);
  assert.equal(r.noSave, true);
});

test('"전부"면 후보 모두, "취소"면 아무것도 지우지 않는다', async () => {
  const mk = () => setup((q, opt) => (opt && opt.confirm ? { deleted: CANDS.filter((c) => opt.ids.includes(c.id)) } : { needConfirm: true, candidates: CANDS, deleted: [] }));
  const s1 = mk();
  await s1.say('주소 잊어줘');
  await s1.say('전부');
  assert.deepEqual(s1.calls[1].opt.ids, ['a', 'b']);
  const s2 = mk();
  await s2.say('주소 잊어줘');
  const r = await s2.say('취소');
  assert.equal(s2.calls.length, 1);
  assert.match(r.message, /지우지 않을게/);
});

test('직접 일치는 바로 잊는다', async () => {
  const s = setup(() => ({ deleted: [{ id: 'x', text: '내 동생 이름은 민준이야' }] }));
  const r = await s.say('동생 이름 잊어줘');
  assert.match(r.message, /잊었어/);
  assert.equal(s.calls.length, 1);
});
