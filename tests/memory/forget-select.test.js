'use strict';
// P-01 회귀 시험: "잊어줘"가 낱말 일부만 같은 다른 장기 기억을 지우지 않는다. 간접 일치·후보 3개 이상은 확인 후에만 지운다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempBase, fakeBus, fakeIpc } = require('./helpers');
const paths = require('../../app/main/core/paths');
const { createMemory } = require('../../app/main/memory/core');
const memoryModule = require('../../app/main/memory');

const ITEMS = [
  '우리 집은 마포구 망원동이야',
  '집중할 때는 먼저 말 걸지 마',
  '우리 집 강아지 이름은 초코야',
  '집에 오면 고양이 밥 챙기라고 알려줘',
  '폰 번호는 010-1234-5678',
  '아이폰 배터리 아끼는 법 알려줘서 고마워',
  '동네 빵집 소금빵이 맛있어',
  '전화 오면 진동으로 알려줘',
];

function setup(t) {
  const base = tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus() });
  mem.start();
  for (const x of ITEMS) mem.remember(x);
  mem.saveTurn({ role: 'user', text: '초코랑 산책했어' });
  return { base, mem };
}
const texts = (m) => m.listLongTerm().map((i) => i.text);

for (const q of ['주소', '집 주소', '우리 집 주소']) {
  test(`P-01: "${q} 잊어줘" — 확인 전에는 아무것도 지우지 않고, 후보는 실제 주소 항목뿐`, (t) => {
    const { mem, base } = setup(t);
    const pv = mem.previewForget(q);
    assert.deepEqual(pv.candidates.map((c) => c.text), ['우리 집은 마포구 망원동이야']);
    assert.equal(pv.candidates[0].match, 'indirect');
    assert.equal(pv.needConfirm, true);
    const r = mem.forget(q);
    assert.equal(r.needConfirm, true);
    assert.equal(r.deleted.length, 0);
    assert.equal(mem.listLongTerm().length, ITEMS.length, '확인 전 삭제 없음');
    assert.equal(mem.listForgotten().length, 0, '확인 전 잊은 항목도 만들지 않음');
    const done = mem.forget(q, { confirm: true });
    assert.deepEqual(done.deleted.map((i) => i.text), ['우리 집은 마포구 망원동이야']);
    for (const keep of ITEMS.slice(1)) assert.ok(texts(mem).includes(keep), keep);
    // 지난 대화 "초코랑 산책했어"는 가려지지 않는다(강아지 항목은 지우지 않았으므로)
    assert.match(JSON.stringify(mem.getContext({ query: '초코' })), /초코랑 산책/);
    // 백업 사본에서도 실제로 지운 항목만 정리
    const bak = fs.readFileSync(path.join(base, '기억', '장기기억', 'items.json.bak'), 'utf8');
    assert.match(bak, /집중할 때는/);
    assert.match(bak, /우리 집 강아지/);
    assert.doesNotMatch(bak, /망원동/);
  });
}

for (const q of ['전화번호', '번호', '연락처']) {
  test(`P-01: "${q} 잊어줘" — 아이폰·전화 항목은 후보가 아니고 실제 번호 항목만`, (t) => {
    const { mem } = setup(t);
    const pv = mem.previewForget(q);
    assert.deepEqual(pv.candidates.map((c) => c.text), ['폰 번호는 010-1234-5678']);
    const r = mem.forget(q, { confirm: pv.needConfirm });
    assert.deepEqual(r.deleted.map((i) => i.text), ['폰 번호는 010-1234-5678']);
    assert.ok(texts(mem).includes('아이폰 배터리 아끼는 법 알려줘서 고마워'));
    assert.ok(texts(mem).includes('전화 오면 진동으로 알려줘'));
  });
}

test('P-01: 직접 일치 2개 이하는 바로 잊고, 3개 이상이면 확인·고른 것만 잊기', (t) => {
  const { mem } = setup(t);
  // "번호" 낱말이 그대로 있는 항목 1개 → 직접 일치 → 바로
  const r1 = mem.forget('폰 번호');
  assert.equal(r1.needConfirm, undefined);
  assert.deepEqual(r1.deleted.map((i) => i.text), ['폰 번호는 010-1234-5678']);
  // "집" 낱말(어간)이 그대로 있는 항목 3개(집은·집·집에) → 확인 필요. "집중"은 아님
  const pv = mem.previewForget('집');
  assert.deepEqual(pv.candidates.map((c) => c.text).sort(), ['우리 집 강아지 이름은 초코야', '우리 집은 마포구 망원동이야', '집에 오면 고양이 밥 챙기라고 알려줘'].sort());
  assert.ok(pv.candidates.every((c) => c.match === 'direct'));
  assert.equal(pv.needConfirm, true);
  const pick = pv.candidates.find((c) => c.text.includes('망원동')).id;
  const r2 = mem.forget('집', { confirm: true, ids: [pick] });
  assert.deepEqual(r2.deleted.map((i) => i.text), ['우리 집은 마포구 망원동이야']);
  assert.ok(texts(mem).includes('우리 집 강아지 이름은 초코야'), '고르지 않은 후보는 남음');
  // 남긴 후보는 재시작 후에도 남고 문맥에도 들어간다(글자 규칙으로 다시 지우지 않음)
  const m2 = createMemory({ paths, bus: fakeBus() });
  m2.start();
  assert.ok(texts(m2).includes('우리 집 강아지 이름은 초코야'));
  assert.match(JSON.stringify(m2.getContext()), /우리 집 강아지/);
});

test('P-01: 생일·나이·이메일은 값 모양이 있어야 후보', (t) => {
  tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus() });
  mem.start();
  for (const x of ['나는 3월 2일에 태어났어', '생일 선물은 책이 좋아', '나는 서른두 살이야', '올해 32살이야', '메일 확인 알림 꺼 줘', '이메일은 kim@example.com 이야']) mem.remember(x);
  assert.deepEqual(mem.previewForget('생일').candidates.map((c) => [c.text, c.match]), [['나는 3월 2일에 태어났어', 'indirect'], ['생일 선물은 책이 좋아', 'direct']]);
  assert.deepEqual(mem.previewForget('나이').candidates.map((c) => c.text), ['올해 32살이야']);
  assert.deepEqual(mem.previewForget('메일').candidates.map((c) => c.text).sort(), ['메일 확인 알림 꺼 줘', '이메일은 kim@example.com 이야'].sort());
  assert.deepEqual(mem.previewForget('이메일').candidates.map((c) => [c.text, c.match]), [['이메일은 kim@example.com 이야', 'direct']]);
});

test('P-01: 버스·rpc 확인 흐름', (t) => {
  tempBase(t);
  const bus = fakeBus();
  const ipc = fakeIpc();
  const api = memoryModule.init({ bus, paths, ipc, settings: null, modules: {} });
  api.remember('우리 집은 마포구 망원동이야');
  bus.emitEvent('memory.forget', { query: '주소', turnId: 'a' });
  const n1 = bus.events.filter((e) => e.type === 'memory.notice').pop();
  assert.equal(n1.kind, 'confirmForget');
  assert.equal(n1.candidates.length, 1);
  assert.equal(api.listLongTerm().length, 1);
  assert.equal(ipc.call('memory.previewForget', { query: '주소' }).candidates.length, 1);
  const r = ipc.call('memory.forget', { query: '주소', confirm: true });
  assert.equal(r.deleted.length, 1);
  assert.equal(api.listLongTerm().length, 0);
});

test('H2: 후보 일부만 골라 잊으면 남긴 후보 관련 대화는 가리지 않음(재시작 포함)', (t) => {
  tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus() });
  mem.start();
  for (const x of ['좋아하는 게임은 롤이야', '스타크래프트 게임 자주 해', '마인크래프트 게임에서 집 지었어']) mem.remember(x);
  for (const x of ['어제 롤 랭크 올렸어', '롤이랑 발로란트 중에 고민돼', '스타크래프트 테란 연습했어', '마인크래프트 서버 열었어', '게임 너무 재밌다']) {
    mem.saveTurn({ role: 'user', text: x });
  }
  const pv = mem.previewForget('게임');
  assert.equal(pv.candidates.length, 3);
  assert.equal(pv.needConfirm, true);
  const lol = pv.candidates.find((c) => c.text.includes('롤')).id;
  const r = mem.forget('게임', { confirm: true, ids: [lol] });
  assert.deepEqual(r.deleted.map((i) => i.text), ['좋아하는 게임은 롤이야']);
  assert.deepEqual(r.tombstone.terms, [], '일부만 고르면 query 낱말로 가리지 않음');
  assert.equal(r.tombstone.partial, true);
  for (const m of [mem, (() => { const m2 = createMemory({ paths, bus: fakeBus() }); m2.start(); return m2; })()]) {
    const s = JSON.stringify(m.getContext({ query: '게임 스타크래프트 마인크래프트 롤', maxChars: 100000, recent: 100 }));
    assert.match(s, /스타크래프트 테란/);
    assert.match(s, /마인크래프트 서버/);
    assert.match(s, /게임 너무 재밌다/);
    assert.match(s, /스타크래프트 게임 자주 해/, '남긴 장기 기억도 문맥에 남음');
    assert.doesNotMatch(s, /롤 랭크|롤이랑|게임은 롤/);
  }
});

test('H2: 후보 전부를 고르면 기존처럼 query 낱말로도 가림', (t) => {
  tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus() });
  mem.start();
  for (const x of ['좋아하는 게임은 롤이야', '스타크래프트 게임 자주 해', '마인크래프트 게임에서 집 지었어']) mem.remember(x);
  mem.saveTurn({ role: 'user', text: '게임 너무 재밌다' });
  const ids = mem.previewForget('게임').candidates.map((c) => c.id);
  const r = mem.forget('게임', { confirm: true, ids });
  assert.equal(r.deleted.length, 3);
  assert.deepEqual(r.tombstone.terms, ['게임']);
  assert.doesNotMatch(JSON.stringify(mem.getContext({ query: '게임' })), /게임 너무/);
});

test('재검증: 확인·지시·한 글자 말만으로는 잊지 않음(needClarify, 잊은 항목 없음)', (t) => {
  tempBase(t);
  const bus = fakeBus();
  const mem = createMemory({ paths, bus });
  mem.start();
  mem.remember('우리 집은 망원동이야');
  mem.saveTurn({ role: 'user', text: '응 그래서 손가락이 아파' });
  mem.saveTurn({ role: 'user', text: '그거 진짜 웃기다' });
  for (const q of ['응', '네', '그래', '그거', '이거', '저거', '그것', '응 그거', '네 그래', '어', '좀']) {
    const r = mem.forget(q);
    assert.equal(r.needClarify, true, q);
    assert.equal(r.tombstone, null, q);
    assert.equal(r.deleted.length, 0, q);
  }
  assert.equal(mem.listForgotten().length, 0);
  assert.equal(mem.listLongTerm().length, 1);
  const s = JSON.stringify(mem.getContext({ recent: 100 }));
  assert.match(s, /손가락이 아파/);
  assert.match(s, /진짜 웃기다/);
});

for (const q of ['사는 곳', '사는 데', '사는곳', '집 주소', '거주지', '동네']) {
  test(`재검증: "${q} 잊어줘" → 주소 항목이 (확인 후) 지워짐`, (t) => {
    tempBase(t);
    const mem = createMemory({ paths, bus: fakeBus() });
    mem.start();
    mem.remember('우리 집은 망원동이야');
    mem.remember('집중할 때는 먼저 말 걸지 마');
    mem.remember('사는 게 힘들 땐 음악 들어');
    const pv = mem.previewForget(q);
    assert.deepEqual(pv.candidates.map((c) => c.text), ['우리 집은 망원동이야'], q);
    const r = mem.forget(q, { confirm: pv.needConfirm });
    assert.deepEqual(r.deleted.map((i) => i.text), ['우리 집은 망원동이야']);
    assert.equal(mem.listLongTerm().length, 2);
  });
}
