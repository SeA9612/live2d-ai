'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempBase, fakeBus, fakeIpc } = require('./helpers');
const paths = require('../../app/main/core/paths');
const { createMemory, dayOf } = require('../../app/main/memory/core');
const memoryModule = require('../../app/main/memory');

function fresh(t, opts = {}) {
  const base = tempBase(t);
  const bus = fakeBus();
  const mem = createMemory({ paths, bus, ...opts });
  mem.start();
  return { base, bus, mem };
}

const ctxText = (c) => JSON.stringify(c);

test('장기 기억: 저장·목록·수정·삭제, 저장 내용 반환', (t) => {
  const { mem, base } = fresh(t);
  const item = mem.remember('내 고양이 이름은 나비', { sourceTurnId: 't_1' });
  assert.equal(item.text, '내 고양이 이름은 나비');
  assert.equal(item.sourceTurnId, 't_1');
  assert.equal(item.saved, true);
  assert.ok(item.id && item.createdAt && item.updatedAt);
  assert.equal(mem.remember('내 고양이 이름은 나비').duplicate, true);
  assert.equal(mem.listLongTerm().length, 1);
  const up = mem.updateLongTerm(item.id, '내 고양이 이름은 초코');
  assert.equal(up.text, '내 고양이 이름은 초코');
  const file = path.join(base, '기억', '장기기억', 'items.json');
  assert.match(fs.readFileSync(file, 'utf8'), /초코/);
  assert.equal(mem.deleteLongTerm(item.id), true);
  assert.equal(mem.listLongTerm().length, 0);
  assert.throws(() => mem.remember('  '));
});

test('대화 기록은 날짜별 JSONL로 자동 저장, 장기 기억으로 자동 승격하지 않음', async (t) => {
  const { mem, base } = fresh(t);
  const r = mem.saveTurn({ role: 'user', text: '안녕', source: 'voice' });
  mem.saveTurn({ role: 'assistant', text: '안녕! 반가워' });
  const file = path.join(base, '기억', '대화기록', `${dayOf(r.ts)}.jsonl`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['id', 'role', 'sessionId', 'source', 'text', 'ts']);
  assert.equal(lines[0].source, 'voice');
  // 요약 함수를 넣고 요약이 생겨도 장기 기억은 비어 있다
  for (let i = 0; i < 40; i++) mem.saveTurn({ role: i % 2 ? 'assistant' : 'user', text: `잡담 ${i}` });
  mem.setSummarizer(async (txt) => `요약: ${txt.split('\n').length}줄`);
  await mem.summarizeNow();
  assert.ok(mem.getContext().summaries.length >= 1);
  assert.equal(mem.listLongTerm().length, 0);
  assert.throws(() => mem.saveTurn({ role: 'user', text: 'data:image/png;base64,AAAA' }));
});

test('요약 함수가 없으면 요약은 대기(가짜 요약 없음)', (t) => {
  const { mem, base } = fresh(t);
  for (let i = 0; i < 50; i++) mem.saveTurn({ role: 'user', text: `말 ${i}` });
  assert.ok(mem.pendingSummaryCount() > 0);
  assert.equal(mem.getContext().summaries.length, 0);
  assert.equal(fs.readdirSync(path.join(base, '기억', '대화요약')).length, 0);
});

test('잊어줘: 장기 기억·원문·요약·검색 색인 모두에서 제외', async (t) => {
  const { mem } = fresh(t);
  mem.saveTurn({ role: 'user', text: '내 생일은 3월 5일이야 기억해줘' });
  mem.remember('내 생일은 3월 5일');
  mem.saveTurn({ role: 'assistant', text: '알겠어! 3월 5일 꼭 기억할게' });
  mem.saveTurn({ role: 'user', text: '생일에 케이크 먹고 싶다' });
  mem.saveTurn({ role: 'assistant', text: '좋지, 무슨 케이크?' });
  for (let i = 0; i < 30; i++) mem.saveTurn({ role: 'user', text: `다른 얘기 ${i}` });
  mem.setSummarizer(async (txt) => (txt.includes('3월 5일') ? '사용자는 3월 5일에 태어났다. 케이크를 좋아한다.' : '잡담'));
  await mem.summarizeNow({ all: true });
  const before = mem.getContext({ query: '3월 5일 생일', maxChars: 100000 });
  assert.match(ctxText(before), /3월 5일/);

  const r = mem.forget('생일');
  assert.equal(r.deleted.length, 1);
  assert.deepEqual(r.tombstone.terms, ['생일']);
  for (const q of ['생일', '3월 5일', '케이크', '태어났다', '']) {
    const c = mem.getContext({ query: q, maxChars: 100000 });
    const s = ctxText(c);
    assert.doesNotMatch(s, /3월 5일/, `query=${q}`);
    assert.doesNotMatch(s, /생일/, `query=${q}`);
    assert.doesNotMatch(mem.formatContext(c), /3월 5일/);
  }
  assert.equal(mem.listLongTerm().length, 0);
  assert.equal(mem.listForgotten().length, 1);
  // 다른 내용은 그대로
  assert.match(ctxText(mem.getContext({ query: '다른 얘기' })), /다른 얘기/);

  // 재시작 후에도 유지(색인 재구성 시 제외)
  const mem2 = createMemory({ paths, bus: fakeBus() });
  mem2.start();
  assert.doesNotMatch(ctxText(mem2.getContext({ query: '생일 3월 5일', maxChars: 100000 })), /3월 5일|생일/);

  // 되돌리기: 원문은 다시 활용, 지운 장기 기억은 돌아오지 않음
  assert.equal(mem2.unforget(r.tombstone.id), true);
  assert.match(ctxText(mem2.getContext({ query: '생일', maxChars: 100000 })), /생일/);
  assert.equal(mem2.listLongTerm().length, 0);
});

test('잊은 뒤 새로 한 대화·새 장기 기억은 다시 활용된다', (t) => {
  const { mem } = fresh(t);
  mem.remember('좋아하는 색은 파랑');
  mem.forget('좋아하는 색');
  const later = Date.now() + 10;
  mem.saveTurn({ role: 'user', text: '좋아하는 색이 초록으로 바뀌었어', ts: later });
  const c = mem.getContext({ query: '좋아하는 색' });
  assert.match(ctxText(c), /초록/);
  assert.doesNotMatch(ctxText(c), /파랑/);
});

test('원문 파일 삭제는 confirm 필요, 잊어줘와 별개', (t) => {
  const { mem, base } = fresh(t);
  const r = mem.saveTurn({ role: 'user', text: '오늘 기록' });
  mem.remember('장기 기억은 남는다');
  const day = dayOf(r.ts);
  assert.throws(() => mem.deleteRecordFiles({ date: day }));
  const out = mem.deleteRecordFiles({ date: day, confirm: true });
  assert.equal(out.removedRecords, 1);
  assert.equal(fs.existsSync(path.join(base, '기억', '대화기록', `${day}.jsonl`)), false);
  assert.equal(mem.getContext().recentTurns.length, 0);
  assert.equal(mem.listLongTerm().length, 1);
  assert.equal(mem.listForgotten().length, 0);
});

test('강제 종료로 잘린 마지막 줄: 건너뛰고 .corrupt 사본, 중복 id 제거', (t) => {
  const base = tempBase(t);
  const dir = path.join(base, '기억', '대화기록');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '2026-11-01.jsonl');
  const a = { id: 'a', ts: 1, role: 'user', text: '첫 줄', source: 'chat', sessionId: 's' };
  const b = { id: 'b', ts: 2, role: 'assistant', text: '둘째 줄', source: 'chat', sessionId: 's' };
  fs.writeFileSync(file, `${JSON.stringify(a)}\n${JSON.stringify(b)}\n${JSON.stringify(a)}\n{"id":"c","ts":3,"role":"us`);
  const mem = createMemory({ paths, bus: fakeBus() });
  const stats = mem.start();
  assert.equal(stats.corrupt, 1);
  assert.equal(stats.duplicates, 1);
  const turns = mem.getContext().recentTurns;
  assert.deepEqual(turns.map((x) => x.id), ['a', 'b']);
  assert.ok(fs.existsSync(`${file}.corrupt`));
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  // 이어 쓰기가 깨진 줄에 붙지 않는다
  mem.saveTurn({ role: 'user', text: '새 줄', ts: Date.parse('2026-11-01T12:00:00') });
  const mem2 = createMemory({ paths, bus: fakeBus() });
  assert.equal(mem2.start().corrupt, 0);
  assert.equal(mem2.getContext().recentTurns.length, 3);
});

test('장기 기억 파일 손상 시 .bak에서 복구', (t) => {
  const { mem, base } = fresh(t);
  mem.remember('하나');
  mem.remember('둘');
  const file = path.join(base, '기억', '장기기억', 'items.json');
  fs.writeFileSync(file, '{깨짐');
  const mem2 = createMemory({ paths, bus: fakeBus() });
  mem2.start();
  assert.deepEqual(mem2.listLongTerm().map((i) => i.text), ['하나']);
});

test('쓸 수 없는 위치: 기록을 버리지 않고 대기, 위치 변경 시 옮겨 씀', (t) => {
  const base = tempBase(t);
  fs.writeFileSync(path.join(base, '기억'), '폴더가 아니라 파일'); // 쓰기 불가 흉내
  const bus = fakeBus();
  const mem = createMemory({ paths, bus });
  mem.start();
  const problem = bus.events.find((e) => e.type === 'memory.locationProblem');
  assert.ok(problem, 'locationProblem 이벤트');
  assert.equal(problem.dir, path.join(base, '기억'));
  mem.saveTurn({ role: 'user', text: '대기열 기록' });
  const item = mem.remember('대기 중인 장기 기억');
  assert.equal(item.saved, false);
  assert.equal(mem.getContext().recentTurns.length, 1); // 메모리에는 남아 있음
  assert.ok(mem.location().queued >= 2);

  const newDir = path.join(base, '새기억');
  const loc = mem.setLocation(newDir);
  assert.equal(loc.problem, null);
  assert.equal(loc.queued, 0);
  assert.equal(paths.memoryDir(), path.resolve(newDir));
  assert.ok(bus.events.some((e) => e.type === 'memory.locationChanged'));
  const mem2 = createMemory({ paths, bus: fakeBus() });
  mem2.start();
  assert.equal(mem2.getContext().recentTurns[0].text, '대기열 기록');
  assert.equal(mem2.listLongTerm()[0].text, '대기 중인 장기 기억');
});

test('위치 변경 시 기존 파일 이전', (t) => {
  const { mem, base } = fresh(t);
  mem.saveTurn({ role: 'user', text: '옮길 기록' });
  mem.remember('옮길 기억');
  fs.mkdirSync(path.join(base, '기억', '페르소나'), { recursive: true });
  fs.writeFileSync(path.join(base, '기억', '페르소나', '현재.txt'), '페르소나');
  mem.setLocation(path.join(base, 'D드라이브'));
  assert.ok(fs.existsSync(path.join(base, 'D드라이브', '페르소나', '현재.txt')));
  const mem2 = createMemory({ paths, bus: fakeBus() });
  mem2.start();
  assert.equal(mem2.listLongTerm().length, 1);
  assert.equal(mem2.getContext().recentTurns.length, 1);
});

test('하루 한 번 백업, 최근 7개만 유지', (t) => {
  const base = tempBase(t);
  let clock = Date.parse('2026-11-01T10:00:00');
  const mem = createMemory({ paths, bus: fakeBus(), now: () => clock });
  mem.start();
  mem.remember('백업 대상');
  for (let d = 0; d < 10; d++) {
    clock += 24 * 3600 * 1000;
    mem.saveTurn({ role: 'user', text: `날 ${d}` });
  }
  const bdir = path.join(base, '기억', '백업');
  const days = fs.readdirSync(bdir);
  assert.equal(days.length, 7);
  assert.ok(fs.existsSync(path.join(bdir, days[days.length - 1], '장기기억.json')));
});

test('init: rpc 처리기 등록과 버스 이벤트', (t) => {
  tempBase(t);
  const bus = fakeBus();
  const ipc = fakeIpc();
  const api = memoryModule.init({ bus, paths, ipc, settings: null, modules: {} });
  for (const n of ['memory.list', 'memory.update', 'memory.delete', 'memory.forgotten', 'memory.unforget', 'memory.deleteRecords', 'memory.setLocation', 'memory.location']) {
    assert.ok(ipc.handlers.has(n), n);
  }
  bus.emitEvent('memory.remember', { text: '이벤트로 저장' });
  const notice = bus.events.find((e) => e.type === 'memory.notice');
  assert.equal(notice.item.text, '이벤트로 저장');
  assert.equal(ipc.call('memory.list').length, 1);
  assert.throws(() => ipc.call('memory.deleteRecords', { all: true }));
  assert.equal(typeof api.parseMemoryIntent, 'function');
});
