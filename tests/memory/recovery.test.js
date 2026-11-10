'use strict';
// B-02 회귀 시험: 손상 복구(.bak·백업/)가 지우거나 잊은 장기 기억을 LLM 문맥으로 되살리지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempBase, fakeBus } = require('./helpers');
const paths = require('../../app/main/core/paths');
const { createMemory } = require('../../app/main/memory/core');

const ctxText = (c) => JSON.stringify(c);

function setup(t, opts = {}) {
  const base = tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus(), ...opts });
  mem.start();
  const dir = path.join(base, '기억');
  return {
    base,
    mem,
    dir,
    longFile: path.join(dir, '장기기억', 'items.json'),
    tombFile: path.join(dir, '잊은항목', 'tombstones.json'),
    logFile: path.join(dir, '장기기억', '삭제기록.jsonl'),
    restart: () => {
      const m = createMemory({ paths, bus: fakeBus(), ...opts });
      const stats = m.start();
      return { m, stats };
    },
  };
}

test('B-02: 목록에서 삭제 → items.json 0바이트 손상 → 재시작해도 삭제 항목이 돌아오지 않음', (t) => {
  const s = setup(t);
  const keep = s.mem.remember('지금 주소는 부산 해운대');
  const old = s.mem.remember('예전 주소는 서울 마포구');
  assert.equal(s.mem.deleteLongTerm(old.id), true);
  // 삭제 직후 .bak에도 삭제 항목 원문이 남지 않는다
  assert.doesNotMatch(fs.readFileSync(`${s.longFile}.bak`, 'utf8'), /마포구/);
  // 정리 전 상태(삭제 항목 포함)를 .bak에 억지로 되돌려 "직전본에 남아 있던" 최악의 경우를 만든다
  fs.writeFileSync(`${s.longFile}.bak`, JSON.stringify([keep, old]));
  fs.writeFileSync(s.longFile, '');
  const { m, stats } = s.restart();
  assert.deepEqual(m.listLongTerm().map((i) => i.text), ['지금 주소는 부산 해운대']);
  assert.doesNotMatch(ctxText(m.getContext({ query: '예전 주소 마포구', maxChars: 100000 })), /마포구/);
  assert.equal(stats.recovered.length, 1);
  assert.equal(stats.recovered[0].from, 'bak');
  assert.ok(fs.existsSync(`${s.longFile}.corrupt`), '손상본 .corrupt 보존');
  // 복구 결과가 본 파일에 다시 써지고, .bak은 손상본으로 덮이지 않는다
  assert.doesNotMatch(fs.readFileSync(s.longFile, 'utf8'), /마포구/);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(`${s.longFile}.bak`, 'utf8')));
});

test('B-02: 잊어줘 → 장기기억·잊은항목 동시 손상 → 잊은 내용이 문맥에 다시 나오지 않음', (t) => {
  const s = setup(t);
  s.mem.saveTurn({ role: 'user', text: '내 생일은 3월 2일이야 기억해줘' });
  s.mem.remember('내 생일은 3월 2일');
  s.mem.remember('좋아하는 음식은 김치찌개');
  const stashLong = fs.readFileSync(s.longFile, 'utf8'); // 잊기 전 상태
  s.mem.forget('생일');
  // 최악의 경우: .bak이 잊기 전 상태 + 잊은항목은 첫 잊기라 .bak 없음 + 둘 다 손상
  assert.equal(fs.existsSync(`${s.tombFile}.bak`), false);
  fs.writeFileSync(`${s.longFile}.bak`, stashLong);
  fs.writeFileSync(s.longFile, '{깨짐');
  fs.writeFileSync(s.tombFile, '[{"id":');
  const { m } = s.restart();
  for (const q of ['생일', '3월 2일', '']) {
    assert.doesNotMatch(ctxText(m.getContext({ query: q, maxChars: 100000 })), /3월 2일|생일/, `query=${q}`);
  }
  assert.deepEqual(m.listLongTerm().map((i) => i.text), ['좋아하는 음식은 김치찌개']);
  // 잊은 항목 목록은 삭제 기록에서 되살아난다
  assert.equal(m.listForgotten().length, 1);
  assert.deepEqual(m.listForgotten()[0].terms, ['생일']);
  assert.ok(fs.existsSync(`${s.tombFile}.corrupt`));
  // 다시 재시작해도 그대로(복구 결과가 파일에 기록됨)
  const again = s.restart().m;
  assert.equal(again.listForgotten().length, 1);
  assert.doesNotMatch(ctxText(again.getContext({ query: '생일 3월 2일', maxChars: 100000 })), /3월 2일/);
});

test('B-02: 본 파일·.bak 모두 손상 → 백업/에서 복구해도 이후 지우거나 잊은 항목은 빠짐', (t) => {
  let clock = Date.parse('2026-11-01T10:00:00');
  const s = setup(t, { now: () => clock });
  const a = s.mem.remember('비밀번호 힌트는 고양이 이름 나비');
  const b = s.mem.remember('예전 회사는 판교');
  s.mem.remember('지금 회사는 강남');
  s.mem.backupNow();
  const day1 = path.join(s.dir, '백업', '2026-11-01');
  const stash = fs.readFileSync(path.join(day1, '장기기억.json'), 'utf8');
  clock += 24 * 3600 * 1000;
  s.mem.deleteLongTerm(b.id);
  s.mem.forget('비밀번호 힌트');
  // 백업 사본도 삭제 시 정리된다
  assert.doesNotMatch(fs.readFileSync(path.join(day1, '장기기억.json'), 'utf8'), /판교|나비/);
  // 정리되기 전 백업(삭제 항목 포함)으로 되돌리고, 본 파일과 .bak을 모두 손상
  fs.writeFileSync(path.join(day1, '장기기억.json'), stash);
  fs.rmSync(path.join(s.dir, '백업', '2026-11-02'), { recursive: true, force: true });
  fs.writeFileSync(s.longFile, '');
  fs.writeFileSync(`${s.longFile}.bak`, 'xx');
  const { m, stats } = s.restart();
  assert.equal(stats.recovered[0].from, 'backup:2026-11-01');
  assert.deepEqual(m.listLongTerm().map((i) => i.text), ['지금 회사는 강남']);
  const ctx = ctxText(m.getContext({ query: '비밀번호 힌트 나비 판교 회사', maxChars: 100000 }));
  assert.doesNotMatch(ctx, /나비|판교/);
  assert.ok(a.id && b.id);
});

test('B-02: 삭제 기록 본 파일이 사라져도 백업/ 사본의 기록을 적용', (t) => {
  const s = setup(t);
  const x = s.mem.remember('지울 기억 하나');
  s.mem.remember('남길 기억');
  const stash = fs.readFileSync(s.longFile, 'utf8');
  s.mem.deleteLongTerm(x.id);
  s.mem.backupNow(); // 오늘 백업에 삭제기록 사본 포함
  fs.rmSync(s.logFile);
  fs.writeFileSync(`${s.longFile}.bak`, stash);
  fs.writeFileSync(s.longFile, '');
  const { m } = s.restart();
  assert.deepEqual(m.listLongTerm().map((i) => i.text), ['남길 기억']);
});

test('B-02: 되돌린 잊은 항목은 손상 복구 뒤에도 되살아나지 않음', (t) => {
  const s = setup(t);
  s.mem.saveTurn({ role: 'user', text: '취미는 등산이야' });
  const r1 = s.mem.forget('등산');
  s.mem.forget('낚시');
  const stash = fs.readFileSync(s.tombFile, 'utf8'); // 두 잊은 항목 모두 포함
  assert.equal(s.mem.unforget(r1.tombstone.id), true);
  fs.writeFileSync(`${s.tombFile}.bak`, stash);
  fs.writeFileSync(s.tombFile, '');
  const { m } = s.restart();
  assert.deepEqual(m.listForgotten().map((x) => x.query), ['낚시']);
  assert.match(ctxText(m.getContext({ query: '등산' })), /등산/);
});

test('B-01 보강: 잊은 뒤 캐릭터 답변이 원문을 그대로 인용하면 가리고, 사용자의 새 언급은 쓴다', (t) => {
  let clock = Date.parse('2026-11-05T10:00:00');
  const s = setup(t, { now: () => clock });
  s.mem.remember('내 비밀번호 힌트는 고양이 이름 나비야');
  clock += 1000;
  s.mem.forget('비밀번호 힌트');
  clock += 1000;
  // 저장되면 안 되는 확인 답변이 새어 들어온 경우(통합 쪽 noSave가 빠졌을 때 대비)
  s.mem.saveTurn({ role: 'assistant', text: '잊었어: "내 비밀번호 힌트는 고양이 이름 나비야". 앞으로 쓰지 않을게.' });
  clock += 1000;
  s.mem.saveTurn({ role: 'user', text: '우리 고양이 나비가 오늘 아팠어' });
  clock += 1000;
  s.mem.saveTurn({ role: 'assistant', text: '나비가 아팠구나, 걱정되겠다' });
  const c = s.mem.getContext({ query: '고양이 이름이 뭐였지', maxChars: 100000 });
  const all = ctxText(c);
  assert.doesNotMatch(all, /비밀번호 힌트는 고양이 이름 나비야/);
  assert.match(all, /나비가 오늘 아팠어/);
  assert.match(all, /나비가 아팠구나/);
  assert.deepEqual(c.recentTurns.map((r) => r.role), ['user', 'assistant']);
  // 재시작 후에도 동일
  const m = s.restart().m;
  assert.doesNotMatch(ctxText(m.getContext({ query: '비밀번호', maxChars: 100000 })), /나비야/);
  // 사용자가 같은 말을 직접 다시 하면 그 기록은 쓴다(사용자 기록은 인용 규칙 대상이 아님)
  clock += 1000;
  m.saveTurn({ role: 'user', text: '다시 알려줄게, 내 비밀번호 힌트는 고양이 이름 나비야' });
  assert.match(ctxText(m.getContext({ maxChars: 100000 })), /다시 알려줄게/);
  // 같은 원문을 다시 기억시키면 그 원문을 인용한 답변도 다시 쓰인다
  clock += 1000;
  m.remember('내 비밀번호 힌트는 고양이 이름 나비야');
  assert.match(ctxText(m.getContext({ maxChars: 100000 }).recentTurns), /잊었어/);
});

test('위치 변경 시 삭제 기록도 새 위치로 옮겨져 이후 손상 복구에 적용', (t) => {
  const s = setup(t);
  const x = s.mem.remember('옮기기 전 지운 기억');
  s.mem.remember('옮길 기억');
  const stash = fs.readFileSync(s.longFile, 'utf8');
  s.mem.deleteLongTerm(x.id);
  const target = path.join(s.base, '새위치');
  fs.mkdirSync(path.join(target, '장기기억'), { recursive: true });
  fs.writeFileSync(path.join(target, '장기기억', '삭제기록.jsonl'), ''); // 새 위치에 원래 이력 파일이 있던 경우
  s.mem.setLocation(target);
  const newLong = path.join(target, '장기기억', 'items.json');
  fs.writeFileSync(`${newLong}.bak`, stash);
  fs.writeFileSync(newLong, '');
  const m = createMemory({ paths, bus: fakeBus() });
  m.start();
  assert.deepEqual(m.listLongTerm().map((i) => i.text), ['옮길 기억']);
});
