'use strict';
// N-01 회귀 시험: "잊어줘"는 지운 장기 기억의 고유 값(예: 강아지 이름 "초코")을 담은 다른 기록·요약도 가린다.
// N-04 성능 시험: 기록 2만 줄에서 기억 추가·삭제 직후 getContext가 100ms 안에 끝난다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempBase, fakeBus } = require('./helpers');
const paths = require('../../app/main/core/paths');
const { createMemory } = require('../../app/main/memory/core');

const ctxText = (c) => JSON.stringify(c);

function setup(t) {
  tempBase(t);
  let clock = Date.parse('2026-11-05T10:00:00');
  const opts = { now: () => (clock += 1000) };
  const mem = createMemory({ paths, bus: fakeBus(), ...opts });
  mem.start();
  return { mem, restart: () => { const m = createMemory({ paths, bus: fakeBus(), ...opts }); m.start(); return m; } };
}

test('N-01: 강아지 이름 잊어줘 → "초코"가 든 다른 대화도 recentTurns·relevant·요약에서 빠짐(재시작 후 포함)', async (t) => {
  const { mem, restart } = setup(t);
  mem.saveTurn({ role: 'user', text: '내 강아지 이름은 초코야 기억해줘' });
  mem.remember('우리 강아지 이름은 초코야');
  mem.saveTurn({ role: 'assistant', text: '이렇게 기억했어: "우리 강아지 이름은 초코야"' });
  mem.saveTurn({ role: 'user', text: '오늘 초코랑 한강 산책 다녀왔어' });
  mem.saveTurn({ role: 'assistant', text: '초코 신났겠다! 산책 좋았어?' });
  mem.saveTurn({ role: 'user', text: '강아지 산책은 매일 해야 해' }); // 값 없는 기록은 남는다
  mem.saveTurn({ role: 'user', text: '점심은 김밥 먹었어' });
  for (let i = 0; i < 30; i++) mem.saveTurn({ role: 'user', text: `다른 얘기 ${i}` });
  mem.setSummarizer(async (txt) => (txt.includes('초코') ? '사용자의 반려견 초코와 한강 산책' : '잡담'));
  await mem.summarizeNow({ all: true });
  assert.match(ctxText(mem.getContext({ query: '초코', maxChars: 100000 })), /초코/);

  const r = mem.forget('강아지 이름');
  assert.equal(r.deleted.length, 1);
  assert.ok(r.tombstone.valueGroups.length >= 1, '고유 값 해시 저장');
  assert.doesNotMatch(JSON.stringify(r.tombstone), /초코/, '잊은 항목 기록에 값 원문을 남기지 않음');

  const check = (m) => {
    for (const q of ['초코', '강아지 이름이 뭐였지', '한강 산책', '']) {
      const c = m.getContext({ query: q, maxChars: 100000, recent: 100 });
      assert.doesNotMatch(ctxText(c), /초코/, `query=${q}`);
      assert.doesNotMatch(m.formatContext(c), /초코/);
    }
    const c = m.getContext({ query: '강아지 산책', maxChars: 100000, recent: 100 });
    assert.match(ctxText(c), /강아지 산책은 매일/, '값이 없는 같은 주제 기록은 유지');
    assert.match(ctxText(c), /김밥/);
  };
  check(mem);
  check(restart()); // chat.history는 재시작 후 getContext().recentTurns를 그대로 보여 준다
});

test('N-01: 잊은 뒤 사용자가 새로 말한 값은 다시 쓰고, 되돌리면 옛 기록도 돌아옴', (t) => {
  const { mem, restart } = setup(t);
  mem.remember('우리 강아지 이름은 초코야');
  mem.saveTurn({ role: 'user', text: '초코가 간식을 좋아해' });
  const r = mem.forget('강아지 이름');
  mem.saveTurn({ role: 'user', text: '새로 데려온 초코는 푸들이야' });
  const m = restart();
  const s = ctxText(m.getContext({ query: '초코', maxChars: 100000 }));
  assert.match(s, /푸들/);
  assert.doesNotMatch(s, /간식/);
  assert.equal(m.unforget(r.tombstone.id), true);
  assert.match(ctxText(m.getContext({ query: '초코 간식', maxChars: 100000 })), /간식/);
});

test('N-01: 흔한 낱말은 가리지 않음(불용어·짧은 낱말·잊기 전 기록에 자주 나온 낱말)', (t) => {
  const { mem } = setup(t);
  for (let i = 0; i < 40; i++) mem.saveTurn({ role: 'user', text: `오늘도 산책 ${i}번째` });
  mem.remember('내 강아지 이름은 초코고 산책을 좋아해');
  mem.saveTurn({ role: 'user', text: '초코 목욕시켰어' });
  mem.forget('강아지 이름');
  const s = ctxText(mem.getContext({ query: '산책', maxChars: 100000, recent: 100 }));
  assert.match(s, /오늘도 산책 3번째/, '자주 나온 "산책"은 값으로 보지 않음');
  assert.doesNotMatch(s, /목욕/, '고유 값 "초코"는 가림');
});

test('N-01: 이메일·숫자 값도 가리고, 장기 기억이 없으면 질의어 규칙만 적용(기존 동작)', (t) => {
  const { mem } = setup(t);
  mem.remember('내 이메일은 kim.minsu@example.com');
  mem.saveTurn({ role: 'user', text: 'kim.minsu@example.com 으로 보내 줘' });
  mem.saveTurn({ role: 'user', text: 'example 사이트 구경했어' });
  mem.remember('내 전화번호는 010 1234 5678');
  mem.saveTurn({ role: 'user', text: '010 1234 5678로 연락 줘' });
  mem.forget('이메일');
  mem.forget('전화번호');
  let s = ctxText(mem.getContext({ query: '보내 연락', maxChars: 100000 }));
  assert.doesNotMatch(s, /kim\.minsu|1234 5678/);
  assert.match(s, /example 사이트/, '이메일 일부 낱말만 있는 기록은 유지');

  mem.saveTurn({ role: 'user', text: '여행 계획은 제주도야' });
  mem.saveTurn({ role: 'user', text: '제주도 맛집 알아봤어' });
  const r = mem.forget('여행 계획');
  assert.equal(r.deleted.length, 0);
  assert.deepEqual(r.tombstone.valueGroups, []);
  s = ctxText(mem.getContext({ query: '제주도', maxChars: 100000 }));
  assert.doesNotMatch(s, /여행 계획은/);
  assert.match(s, /제주도 맛집/);
});

test('N-04: 기록 2만 줄 — 기억 추가·삭제 직후 getContext < 100ms', { skip: process.env.SKIP_PERF ? 'SKIP_PERF' : false }, (t) => {
  const base = tempBase(t);
  const dir = path.join(base, '기억', '대화기록');
  fs.mkdirSync(dir, { recursive: true });
  const filler = '오늘은 날씨가 정말 좋아서 산책을 다녀왔는데 기분이 아주 상쾌했어 너는 어땠어 나도 그런 날이 좋더라 ';
  const t0 = Date.parse('2026-11-01T00:00:00');
  const lines = [];
  for (let i = 0; i < 20000; i++) {
    lines.push(JSON.stringify({ id: `t${i}`, ts: t0 + i, role: i % 2 ? 'assistant' : 'user', text: filler + i, source: 'chat', sessionId: 's' }));
  }
  fs.writeFileSync(path.join(dir, '2026-11-01.jsonl'), `${lines.join('\n')}\n`);
  const mem = createMemory({ paths, bus: fakeBus() });
  let s = Date.now();
  mem.start();
  const startMs = Date.now() - s;
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(mem.remember(`장기 기억 항목 번호 ${i} 내용은 이야기${i} ${i * i}`).id);
  s = Date.now();
  for (let i = 0; i < 5; i++) mem.forget(`항목 번호 ${i}`);
  const forgetMs = (Date.now() - s) / 5;
  mem.getContext({ query: '산책' });

  s = Date.now();
  mem.remember('새로운 기억 하나');
  mem.getContext({ query: '산책' });
  const afterAdd = Date.now() - s;
  s = Date.now();
  mem.deleteLongTerm(ids[9]);
  mem.getContext({ query: '산책' });
  const afterDel = Date.now() - s;
  s = Date.now();
  mem.saveTurn({ role: 'user', text: '새 기록 하나' });
  mem.getContext({ query: '' });
  const afterSave = Date.now() - s;
  t.diagnostic(`start ${startMs}ms, forget ${forgetMs}ms/회, add+ctx ${afterAdd}ms, delete+ctx ${afterDel}ms, save+ctx ${afterSave}ms`);
  assert.ok(afterAdd < 100, `add+getContext ${afterAdd}ms`);
  assert.ok(afterDel < 100, `delete+getContext ${afterDel}ms`);
  assert.ok(afterSave < 100, `save+getContext ${afterSave}ms`);
});
