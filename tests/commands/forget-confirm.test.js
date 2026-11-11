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

test('Q-01: 확인 대기 중 다른 명령은 그대로 처리하고, 엉뚱한 답에는 한 번만 다시 묻는다', async () => {
  const mk = () => setup((q, opt) => (opt && opt.confirm ? { deleted: [] } : { needConfirm: true, candidates: CANDS, deleted: [] }));
  const s1 = mk();
  await s1.say('주소 잊어줘');
  const r1 = await s1.say('지금 몇 시야');
  assert.match(r1.message, /시/);
  assert.equal(s1.api.getPending(), null);
  const s2 = mk();
  await s2.say('주소 잊어줘');
  const a = await s2.say('음 글쎄');
  assert.match(a.message, /다른 이야기를 하면/);
  const b = await s2.say('오늘 날씨 좋다');
  assert.equal(b.handled, false, '두 번째엔 확인을 접고 대화로 넘긴다');
  assert.equal(s2.api.getPending(), null);
  assert.equal(s2.calls.length, 1, '아무것도 지우지 않음');
});

test('H3: 후보가 하나면 응/취소로만 묻고 "응"이면 그것을 잊는다', async () => {
  const one = [CANDS[0]];
  const s = setup((q, opt) => (opt && opt.confirm ? { deleted: one.filter((c) => opt.ids.includes(c.id)) } : { needConfirm: true, candidates: one, deleted: [] }));
  const r = await s.say('주소 잊어줘');
  assert.match(r.message, /"응" 또는 "취소"/);
  const r2 = await s.say('응');
  assert.deepEqual(s.calls[1].opt, { confirm: true, ids: ['a'] });
  assert.match(r2.message, /잊었어/);
});

test('K1: 짧은 지식 질문("~방법 알려줘")은 질문 정리 대상으로 쓰인다', async () => {
  const { EventEmitter } = require('events');
  const bus = new EventEmitter();
  bus.emitEvent = (type, p = {}) => { bus.emit(type, { type, ...p }); };
  const v = { 'mic.enabled': true, 'character.name': '히요리', 'llm.handoffTarget': 'claude' };
  const settings = { get: (k) => v[k], set: (k, x) => { v[k] = x; return true; } };
  let prepared = null;
  const llm = { handoff: {
    prepare: async ({ request }) => { prepared = request; return { ok: true, text: request }; },
    run: async ({ request }) => { prepared = request; return { ok: true, message: '복사했어' }; },
  } };
  const api = commands.init({ bus, settings, modules: { llm } }, { now: () => 1000, setTimeout: () => 0, clearTimeout: () => {} });
  await api.tryHandle({ text: '자바스크립트에서 배열을 섞는 좋은 방법 알려줘', origin: 'user_chat', turnId: 1 });
  const r = await api.tryHandle({ text: '질문 정리해서 복사해줘', origin: 'user_chat', turnId: 2 });
  assert.ok(prepared && prepared.includes('배열'), `질문이 넘어가야 함: ${prepared} / ${r.message}`);
});
