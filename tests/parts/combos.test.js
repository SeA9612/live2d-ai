'use strict';
// 카테고리 12 조합 저장: 외형·움직임·표정(+선택 목소리) 저장·불러오기·삭제. 페르소나는 절대 담지 않는다.
// 1차 검수 PM-A D5. 원본 모델이 있으면 실제 parts 모듈(임시 실행 폴더)로도 확인한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createComboStore, sanitize, idFromName, DIR_COMBO } = require('../../app/main/parts/combos');
const { runOnce, tmpBase, SRC } = require('./firstrun.helper');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-combo-'));

test('조합 저장소: 저장·목록·읽기·덮어쓰기·삭제, 위치는 parts/조합/', () => {
  const partsDir = tmp();
  try {
    const st = createComboStore({ partsDir });
    assert.deepEqual(st.list(), []);
    const r = st.save('평소 히요리', { appearance: 'hiyori_pro', motionSet: 'hiyori_pro_basic', expressions: '' });
    assert.equal(r.ok, true);
    assert.equal(r.overwritten, false);
    assert.ok(fs.existsSync(path.join(partsDir, DIR_COMBO, '평소 히요리.json')));
    const again = st.save('평소 히요리', { appearance: 'hiyori_pro', motionSet: 'other' });
    assert.equal(again.overwritten, true);
    assert.equal(st.read('평소 히요리').motionSet, 'other');
    st.save('목소리 포함', { appearance: 'a', motionSet: 'm', voice: { engine: 'winrt_onecore', voiceId: 'ko-KR-x' } });
    assert.deepEqual(st.list().map((c) => c.name), ['목소리 포함', '평소 히요리']);
    assert.deepEqual(st.read('목소리 포함').voice, { engine: 'winrt_onecore', voiceId: 'ko-KR-x' });
    assert.equal(st.remove('평소 히요리').ok, true);
    assert.equal(st.remove('평소 히요리').ok, false);
    assert.deepEqual(st.list().map((c) => c.id), ['목소리 포함']);
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); }
});

test('조합에는 페르소나·기억·LLM 값이 들어가지 않는다(저장·읽기 모두)', () => {
  const partsDir = tmp();
  try {
    const st = createComboStore({ partsDir });
    st.save('섞임', { appearance: 'a', motionSet: 'm', persona: '츤데레', 'persona.text': 'x', memory: ['비밀'], llm: { chatProvider: 'codex' } });
    const raw = JSON.parse(fs.readFileSync(path.join(partsDir, DIR_COMBO, '섞임.json'), 'utf8'));
    for (const k of Object.keys(raw)) assert.ok(['schema', 'name', 'createdAt', 'updatedAt', 'appearance', 'motionSet', 'expressions', 'voice'].includes(k), k);
    assert.doesNotMatch(JSON.stringify(raw), /츤데레|비밀|codex/);
    // 손으로 페르소나를 넣은 파일도 읽을 때 버린다
    raw.persona = '손으로 넣음';
    fs.writeFileSync(path.join(partsDir, DIR_COMBO, '섞임.json'), `﻿${JSON.stringify(raw)}`);
    const c = st.read('섞임');
    assert.equal(c.persona, undefined);
    assert.equal(c.appearance, 'a');
    assert.deepEqual(Object.keys(sanitize({ persona: 'p', appearance: 'a' })).sort(), ['appearance', 'expressions', 'motionSet']);
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); }
});

test('조합 이름: 파일에 못 쓰는 문자·예약 이름·경로 탈출을 막는다', () => {
  assert.equal(idFromName('  내 조합 1  '), '내 조합 1');
  assert.equal(idFromName('a/b\\c:d*?"<>|'), 'abcd');
  assert.equal(idFromName('../../밖'), '밖');
  assert.equal(idFromName('...'), null);
  assert.equal(idFromName('CON'), null);
  assert.equal(idFromName(''), null);
  assert.equal(idFromName('가'.repeat(60)).length, 40);
  const partsDir = tmp();
  try {
    const st = createComboStore({ partsDir });
    assert.equal(st.save('', { appearance: 'a' }).ok, false);
    assert.equal(st.save('빈 조합', {}).ok, false);
    assert.equal(st.read('../x'), null);
    assert.equal(st.remove('../../x').ok, false);
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); }
});

const skip = fs.existsSync(SRC) ? false : '원본 모델 없음';

test('parts 모듈: 조합 저장 → 다른 선택 → 불러오기, 페르소나·기억은 건드리지 않는다', { skip }, async () => {
  const base = tmpBase();
  try {
    const { handlers, ctx, events } = await runOnce(base);
    const values = {};
    const origGet = ctx.settings.get;
    ctx.settings.get = (k) => (k in values ? values[k] : origGet(k));
    const origSet = ctx.settings.set;
    const setKeys = [];
    ctx.settings.set = (k, v) => { setKeys.push(k); values[k] = v; return origSet(k, v); };
    values['voice.engine'] = 'winrt_onecore';
    values['voice.voiceId'] = 'ko-KR-SunHi';

    const saved = handlers.get('parts.comboSave')({ name: '기본 히요리', includeVoice: true });
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.combo.voice, { engine: 'winrt_onecore', voiceId: 'ko-KR-SunHi' });
    assert.equal(saved.combo.appearance, 'hiyori_pro');
    assert.equal(saved.combo.motionSet, 'hiyori_pro_basic');
    assert.ok(fs.existsSync(path.join(base, 'parts', '조합', '기본 히요리.json')));
    assert.equal((await handlers.get('parts.list')({})).combos.length, 1);

    // 표정 묶음 선택(파츠 전용 설정 파일) → loadInfo에 반영
    assert.equal(handlers.get('parts.select')({ expressions: 'hiyori_pro_basic' }).ok, true);
    assert.equal((await handlers.get('parts.loadInfo')({})).expressionsId, 'hiyori_pro_basic');
    assert.equal(handlers.get('parts.select')({ expressions: '없는것' }).ok, false);

    // 다른 선택으로 바꾼 뒤 불러오기
    ctx.settings.set('parts.motionSet', '');
    values['voice.voiceId'] = 'other';
    setKeys.length = 0;
    const before = events.filter((e) => e.type === 'parts.load').length;
    const r = handlers.get('parts.comboApply')({ id: '기본 히요리' });
    assert.equal(r.ok, true);
    assert.equal(r.voiceApplied, true);
    assert.equal(ctx.settings.get('parts.motionSet'), 'hiyori_pro_basic');
    assert.equal(values['voice.voiceId'], 'ko-KR-SunHi');
    assert.ok(events.filter((e) => e.type === 'parts.load').length > before, '렌더러에 다시 알림');
    for (const k of setKeys) assert.match(k, /^(parts\.appearance|parts\.motionSet|voice\.engine|voice\.voiceId)$/, `조합 적용이 바꾼 키: ${k}`);
    assert.ok(!events.some((e) => /^(persona|memory)\./.test(e.type)), '페르소나·기억 이벤트 없음');
    // 조합 파일에도 페르소나 없음
    const raw = fs.readFileSync(path.join(base, 'parts', '조합', '기본 히요리.json'), 'utf8');
    assert.doesNotMatch(raw, /persona|페르소나/);

    // 목소리 빼고 불러오기
    values['voice.voiceId'] = 'keep';
    assert.equal(handlers.get('parts.comboApply')({ id: '기본 히요리', withVoice: false }).voiceApplied, false);
    assert.equal(values['voice.voiceId'], 'keep');

    // 없는 파츠가 든 조합은 아무것도 바꾸지 않는다
    const st = createComboStore({ partsDir: path.join(base, 'parts') });
    st.save('깨진 조합', { appearance: 'no_such', motionSet: 'hiyori_pro_basic' });
    setKeys.length = 0;
    const bad = handlers.get('parts.comboApply')({ id: '깨진 조합' });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /no_such/);
    assert.deepEqual(setKeys, []);

    assert.equal(handlers.get('parts.comboDelete')({ id: '기본 히요리' }).ok, true);
    assert.deepEqual(handlers.get('parts.comboList')({}).map((c) => c.id), ['깨진 조합']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
