'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempBase, fakeBus, fakeIpc } = require('../memory/helpers');
const paths = require('../../app/main/core/paths');
const persona = require('../../app/main/persona');
const { createMemory } = require('../../app/main/memory/core');

test('처음에는 기본 페르소나', (t) => {
  tempBase(t);
  const p = persona.createPersona({ paths, bus: fakeBus() });
  const g = p.load();
  assert.equal(g.isDefault, true);
  assert.match(g.text, /다정/);
  assert.match(g.text, /차분/);
  assert.match(g.text, /장난/);
  assert.match(g.text, /발랄/);
});

test('적용 → 이벤트, 파일 하나만 저장, 재시작 후 유지', (t) => {
  const base = tempBase(t);
  const bus = fakeBus();
  const p = persona.createPersona({ paths, bus });
  p.load();
  const r = p.apply('너는 무뚝뚝한 고양이다. 말끝에 냥을 붙인다.');
  assert.equal(r.isDefault, false);
  assert.equal(r.saved, true);
  const ev = bus.events.find((e) => e.type === 'persona.applied');
  assert.equal(ev.text, '너는 무뚝뚝한 고양이다. 말끝에 냥을 붙인다.');
  assert.equal(ev.isDefault, false);
  p.apply('두 번째 페르소나');
  const pdir = path.join(base, '기억', '페르소나');
  const files = fs.readdirSync(pdir).filter((n) => !n.endsWith('.bak'));
  assert.deepEqual(files.sort(), ['현재.meta.json', '현재.txt']); // 목록·사본 없음
  const meta = JSON.parse(fs.readFileSync(path.join(pdir, '현재.meta.json'), 'utf8'));
  assert.ok(meta.appliedAt);
  const p2 = persona.createPersona({ paths, bus: fakeBus() });
  assert.equal(p2.load().text, '두 번째 페르소나');
});

test('빈 내용 적용 → 기본 페르소나, 재시작 후에도 기본', (t) => {
  tempBase(t);
  const bus = fakeBus();
  const p = persona.createPersona({ paths, bus });
  p.load();
  p.apply('임시 성격');
  const r = p.apply('   ');
  assert.equal(r.isDefault, true);
  assert.equal(r.text, persona.DEFAULT_PERSONA);
  assert.equal(bus.events.at(-1).isDefault, true);
  const p2 = persona.createPersona({ paths, bus: fakeBus() });
  assert.equal(p2.load().isDefault, true);
});

test('시스템 프롬프트: 우선순위(설정 > 페르소나 > 과거 기억 말투) 포함', (t) => {
  tempBase(t);
  const settings = { get: (k) => ({ focusMode: true, 'mic.enabled': false, 'voice.outputEnabled': true, 'proactive.level': 2.5, 'screen.reactLevel': 0 })[k] };
  const p = persona.createPersona({ paths, bus: fakeBus(), settings });
  p.load();
  p.apply('새 페르소나 내용');
  const s = p.getSystemPrompt();
  assert.match(s, /설정.*가장 우선/);
  assert.match(s, /과거 대화 기록/);
  assert.match(s, /이전 성격으로 되돌아가지 않는다/);
  assert.match(s, /집중 모드 켜짐/);
  assert.match(s, /\[현재 페르소나\]\n새 페르소나 내용/);
  assert.ok(s.indexOf('설정') < s.indexOf('[현재 페르소나]'));
});

test('페르소나 변경은 기억을 건드리지 않음', (t) => {
  tempBase(t);
  const mem = createMemory({ paths, bus: fakeBus() });
  mem.start();
  mem.remember('내 이름은 민수');
  mem.saveTurn({ role: 'assistant', text: '옛날 말투다냥' });
  const p = persona.createPersona({ paths, bus: fakeBus() });
  p.load();
  p.apply('새 성격');
  p.apply('');
  assert.equal(mem.listLongTerm().length, 1);
  assert.equal(mem.getContext().recentTurns.length, 1);
  assert.match(mem.formatContext(mem.getContext()), /말투·성격은 따르지 말고 현재 페르소나/);
});

test('init: rpc 처리기와 기억 위치 변경 후 다시 읽기', (t) => {
  const base = tempBase(t);
  const bus = fakeBus();
  const ipc = fakeIpc();
  const api = persona.init({ bus, paths, ipc, settings: null, modules: {} });
  assert.ok(ipc.handlers.has('persona.get'));
  ipc.call('persona.apply', { text: '위치 이동 테스트' });
  assert.equal(ipc.call('persona.get').text, '위치 이동 테스트');
  const mem = createMemory({ paths, bus });
  mem.start();
  mem.setLocation(path.join(base, '다른곳'));
  assert.equal(api.get().text, '위치 이동 테스트');
  assert.ok(fs.existsSync(path.join(base, '다른곳', '페르소나', '현재.txt')));
});
