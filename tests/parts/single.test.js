'use strict';
// 개별 동작·표정 등록·교체(카테고리 2 "각 동작을 독립적으로 등록·교체", PM-A 2차 E1).
// 형식 검사, 외형 호환(full/partial/incompatible), 태그별 배정, 절차적 자세 규칙, 조합 저장 포함.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SG = require('../../app/main/parts/single');
const { runOnce, tmpBase, SRC } = require('./firstrun.helper');

const ROOT = path.resolve(__dirname, '..', '..');
const WAVE = path.join(ROOT, 'parts', '움직임', 'hiyori_pro_basic', 'ours', 'wave.motion3.json');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-single-'));

function motion3(params, { duration = 1.5, loop = false } = {}) {
  return {
    Version: 3, Meta: { Duration: duration, Fps: 30, Loop: loop, CurveCount: params.length },
    Curves: params.map((id) => ({ Target: 'Parameter', Id: id, Segments: [0, 0, 0, 1, 10] })),
  };
}
const exp3 = (params) => ({ Type: 'Live2D Expression', FadeInTime: 0.2, Parameters: params.map(([id, v, b]) => ({ Id: id, Value: v, Blend: b })) });
function writeTmp(dir, name, obj) { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(obj)); return f; }

const APP = { parameters: ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamEyeLSmile', 'ParamArmRA', 'ParamBodyAngleX', 'ParamCheek'].map((id) => ({ id })), parts: ['PartArmA'] };

test('형식 검사: motion3·exp3 필수 부분', () => {
  assert.deepEqual(SG.validateMotion3(motion3(['ParamAngleX'])), []);
  assert.ok(SG.validateMotion3({ Version: 3, Meta: { Duration: 1 }, Curves: [] }).length);
  assert.ok(SG.validateMotion3({ Meta: { Duration: 0 }, Curves: [{ Target: 'Parameter', Id: 'a', Segments: [0, 'x'] }] }).length >= 2);
  assert.ok(SG.validateMotion3(null).length);
  assert.deepEqual(SG.validateExp3(exp3([['ParamCheek', 1, 'Add']])), []);
  assert.ok(SG.validateExp3({ Type: 'Other', Parameters: [] }).length);
  assert.ok(SG.validateExp3({ Parameters: [{ Id: 'a', Value: 1, Blend: 'Weird' }] }).length);
  assert.equal(SG.kindOfFile('a.motion3.json'), 'motion');
  assert.equal(SG.kindOfFile('A.EXP3.JSON'), 'expression');
  assert.equal(SG.kindOfFile('a.json'), null);
  assert.deepEqual(SG.exp3ToExpression('joy', exp3([['ParamCheek', 1, 'Multiply']])).params, [{ id: 'ParamCheek', value: 1, blend: 'Multiply' }]);
});

test('호환: full / partial(30% 이하 없음) / incompatible / unknown', () => {
  const t = (params) => ({ targets: { params, parts: [] } });
  assert.equal(SG.compatOf(t(['ParamAngleX', 'ParamArmRA']), APP).level, 'full');
  assert.equal(SG.compatOf(t(['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamNope']), APP).level, 'partial');
  const bad = SG.compatOf(t(['ParamX1', 'ParamX2', 'ParamAngleX']), APP);
  assert.equal(bad.level, 'incompatible');
  assert.deepEqual(bad.missing, ['ParamX1', 'ParamX2']);
  assert.equal(SG.compatOf(t(['ParamAngleX']), { parameters: [] }).level, 'unknown');
  assert.equal(SG.compatOf(t(['ParamAngleX']), null).level, 'unknown');
});

test('등록소: 등록·같은 id 교체·삭제, 태그·이름 검사, 위치는 parts/움직임/_개별/', () => {
  const partsDir = tmp();
  const src = tmp();
  try {
    const st = SG.createSingleStore({ partsDir });
    assert.equal(st.dir, path.join(partsDir, '움직임', '_개별'));
    const f1 = writeTmp(src, 'my wave.motion3.json', motion3(['ParamArmRA', 'ParamAngleZ']));
    assert.match(st.importFile({ srcFile: f1 }).message, /태그/);
    assert.match(st.importFile({ srcFile: f1, tags: 'Wave!!' }).message, /태그 형식/);
    const r = st.importFile({ srcFile: f1, tags: 'wave, greet' });
    assert.equal(r.ok, true);
    assert.equal(r.id, 'my_wave');
    assert.deepEqual(r.item.tags, ['wave', 'greet']);
    assert.deepEqual(r.item.targets.params, ['ParamArmRA', 'ParamAngleZ']);
    assert.ok(fs.existsSync(path.join(st.dir, 'my_wave.motion3.json')));
    // 같은 id 교체
    const f2 = writeTmp(src, 'v2.motion3.json', motion3(['ParamAngleX'], { duration: 3 }));
    const r2 = st.importFile({ srcFile: f2, id: 'my_wave', tags: ['wave'] });
    assert.equal(r2.replaced, true);
    assert.equal(st.list().length, 1);
    assert.equal(st.get('my_wave').duration, 3);
    // 형식 오류·종류 오류
    assert.match(st.importFile({ srcFile: writeTmp(src, 'x.json', {}) }).message, /motion3\.json 또는 \.exp3\.json/);
    assert.match(st.importFile({ srcFile: writeTmp(src, 'b.motion3.json', { Version: 3 }), tags: 'nod' }).message, /형식이 맞지 않아요/);
    // 표정
    const e = st.importFile({ srcFile: writeTmp(src, 'blush.exp3.json', exp3([['ParamCheek', 1, 'Add']])), exprName: 'shy' });
    assert.equal(e.ok, true);
    assert.equal(e.item.exprName, 'shy');
    assert.equal(st.readExpression(st.get('blush')).params[0].blend, 'Add');
    assert.equal(st.remove('my_wave').ok, true);
    assert.equal(fs.existsSync(path.join(st.dir, 'my_wave.motion3.json')), false);
    assert.equal(st.remove('my_wave').ok, false);
    assert.deepEqual(st.list().map((x) => x.id), ['blush']);
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});

test('배정 합치기: 태그별로 묶음 모션 대신 개별 모션, 절차적 자세는 완전 호환만, 호환 안 되면 건너뜀', () => {
  const partsDir = tmp();
  const src = tmp();
  try {
    const st = SG.createSingleStore({ partsDir });
    st.importFile({ srcFile: writeTmp(src, 'full.motion3.json', motion3(['ParamAngleX', 'ParamArmRA'])), tags: 'wave' });
    st.importFile({ srcFile: writeTmp(src, 'part.motion3.json', motion3(['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamNope'])), tags: 'nod' });
    st.importFile({ srcFile: writeTmp(src, 'bad.motion3.json', motion3(['ParamX1', 'ParamX2'])), tags: 'think' });
    const set = { id: 'base', dir: '/x', manifest: { motions: [{ id: 'wave', file: 'ours/wave.motion3.json', tags: ['wave'] }], stateMap: { wave: ['wave'], nod: ['nod'] } } };
    const ov = SG.sanitizeOverrides({ tags: { wave: 'full', nod: 'part', think: 'bad', walk: 'part', sit: 'full', 'bad tag': 'full' }, expressions: { joy: '../x' } });
    assert.deepEqual(ov.expressions, {});
    assert.equal(ov.tags['bad tag'], undefined);
    const r = SG.mergeMotionOverrides(set, ov, st, APP);
    const mm = r.motionSet.manifest;
    assert.deepEqual(mm.stateMap.wave, ['user:full']);
    assert.deepEqual(mm.stateMap.nod, ['user:part']);
    assert.deepEqual(mm.stateMap.sit, ['user:full'], '완전 호환이면 절차적 자세에도 배정');
    assert.equal(mm.stateMap.walk, undefined, '일부 호환은 절차적 자세에 쓰지 않음');
    assert.equal(mm.stateMap.think, undefined);
    assert.deepEqual(r.skipped.map((s) => s.tag).sort(), ['think', 'walk']);
    assert.deepEqual(mm.userTags.sort(), ['nod', 'sit', 'wave']);
    const um = mm.motions.find((m) => m.id === 'user:full');
    assert.equal(um.absFile, path.join(st.dir, 'full.motion3.json'));
    assert.equal(set.manifest.stateMap.wave[0], 'wave', '원래 묶음 정보는 바꾸지 않음');
    // 묶음이 없어도 개별 모션만으로
    const r2 = SG.mergeMotionOverrides(null, { tags: { wave: 'full' } }, st, APP);
    assert.deepEqual(r2.motionSet.manifest.stateMap.wave, ['user:full']);
    // 배정 없음 → 그대로
    assert.equal(SG.mergeMotionOverrides(set, { tags: {} }, st, APP).motionSet, set);
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});

test('표정 배정: 같은 이름은 교체, 없는 이름은 추가', () => {
  const partsDir = tmp();
  const src = tmp();
  try {
    const st = SG.createSingleStore({ partsDir });
    st.importFile({ srcFile: writeTmp(src, 'blush.exp3.json', exp3([['ParamCheek', 1, 'Add']])), exprName: 'shy' });
    const base = { expressions: [{ name: 'joy', params: [] }, { name: 'shy', params: [{ id: 'ParamEyeLSmile', value: 1, blend: 'Overwrite' }] }] };
    const r = SG.mergeExpressionOverrides(base, { expressions: { shy: 'blush', blushy: 'blush' } }, st);
    assert.equal(r.expressions.expressions.length, 3);
    assert.deepEqual(r.expressions.expressions.find((e) => e.name === 'shy').params, [{ id: 'ParamCheek', value: 1, blend: 'Add' }]);
    assert.ok(r.expressions.expressions.some((e) => e.name === 'blushy'));
    assert.equal(base.expressions[1].params[0].id, 'ParamEyeLSmile', '원본 불변');
  } finally { fs.rmSync(partsDir, { recursive: true, force: true }); fs.rmSync(src, { recursive: true, force: true }); }
});

const skip = fs.existsSync(SRC) && fs.existsSync(WAVE) ? false : '원본 모델 없음';

test('parts 모듈: 개별 모션 등록·배정 → parts.load 반영, 교체·해제·삭제, 조합에 포함', { skip }, async () => {
  const base = tmpBase();
  const src = tmp();
  try {
    const { handlers, events } = await runOnce(base);
    const loadsBefore = () => events.filter((e) => e.type === 'parts.load').length;
    // 실제 히요리 외형과 완전 호환인 우리 wave 모션을 "nod"에도 쓰도록 등록
    const n0 = loadsBefore();
    const r = handlers.get('parts.singleImport')({ srcFile: WAVE, id: 'wave2', tags: 'nod', assign: true });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.compat.level, 'full');
    assert.equal(r.assigned, true);
    assert.ok(loadsBefore() > n0, '렌더러에 다시 알림');
    let info = await handlers.get('parts.loadInfo')({});
    assert.deepEqual(info.motionSet.manifest.stateMap.nod, ['user:wave2']);
    assert.deepEqual(info.userOverrides.motions, [{ tag: 'nod', id: 'wave2', level: 'full' }]);
    const def = info.motionSet.manifest.motions.find((m) => m.id === 'user:wave2');
    // 렌더러는 parts.readFile로 읽는다(parts 폴더 안만 허용)
    assert.ok(handlers.get('parts.readFile')({ path: def.absFile }).length > 100);
    assert.ok(info.motionSet.manifest.motions.some((m) => m.id === 'wave' && m.file), '묶음의 다른 모션은 그대로');
    // 호환 안 되는 모션은 배정 거절
    const bad = writeTmp(src, 'alien.motion3.json', motion3(['ParamAlien1', 'ParamAlien2', 'ParamAlien3']));
    const rb = handlers.get('parts.singleImport')({ srcFile: bad, tags: 'think', assign: true });
    assert.equal(rb.ok, true);
    assert.equal(rb.compat.level, 'incompatible');
    assert.equal(rb.assigned, false);
    assert.match(handlers.get('parts.singleAssign')({ tag: 'think', id: 'alien' }).message, /맞지 않아요/);
    // 절차적 자세는 완전 호환만: 일부 호환 모션을 walk에 배정 → 거절
    const part = writeTmp(src, 'part.motion3.json', motion3(['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamAlien']));
    handlers.get('parts.singleImport')({ srcFile: part, tags: 'walk' });
    assert.match(handlers.get('parts.singleAssign')({ tag: 'walk', id: 'part' }).message, /기본 자세는 완전 호환/);
    assert.equal(handlers.get('parts.singleAssign')({ tag: 'walk', id: 'wave2' }).ok, true);
    // 종류가 다르면 거절
    assert.match(handlers.get('parts.singleAssign')({ expression: 'joy', id: 'wave2' }).message, /표정 파일/);
    // 표정 등록·배정
    const ef = writeTmp(src, 'blush.exp3.json', exp3([['ParamCheek', 1, 'Add']]));
    assert.equal(handlers.get('parts.singleImport')({ srcFile: ef, exprName: 'shy', assign: true }).assigned, true);
    info = await handlers.get('parts.loadInfo')({});
    assert.deepEqual(info.expressions.expressions.find((e) => e.name === 'shy').params, [{ id: 'ParamCheek', value: 1, blend: 'Add' }]);
    // 목록
    const list = handlers.get('parts.singleList')({});
    assert.deepEqual(list.items.map((x) => x.id).sort(), ['alien', 'blush', 'part', 'wave2']);
    assert.deepEqual(list.overrides, { tags: { nod: 'wave2', walk: 'wave2' }, expressions: { shy: 'blush' } });
    assert.ok(list.proceduralTags.includes('walk'));
    assert.ok(!(await handlers.get('parts.list')({})).motionSets.some((m) => m.id === '_개별'), '등록소 폴더는 묶음 목록에 안 나옴');
    // 미리보기 정보
    const pf = handlers.get('parts.singleFile')({ id: 'blush' });
    assert.equal(pf.expression.name, 'shy');
    // 조합 저장에 배정 포함 → 해제 → 조합 불러오기로 복원
    assert.equal(handlers.get('parts.comboSave')({ name: '개별 포함' }).combo.overrides.tags.nod, 'wave2');
    assert.equal(handlers.get('parts.singleAssign')({ tag: 'nod', id: null }).ok, true);
    assert.equal(handlers.get('parts.singleList')({}).overrides.tags.nod, undefined);
    const ap = handlers.get('parts.comboApply')({ id: '개별 포함' });
    assert.equal(ap.ok, true);
    assert.equal(handlers.get('parts.singleList')({}).overrides.tags.nod, 'wave2');
    // 삭제하면 배정도 풀리고, 그 항목이 든 조합은 불러오지 않는다
    assert.equal(handlers.get('parts.singleRemove')({ id: 'wave2' }).ok, true);
    assert.deepEqual(handlers.get('parts.singleList')({}).overrides.tags, {});
    info = await handlers.get('parts.loadInfo')({});
    assert.notDeepEqual(info.motionSet.manifest.stateMap.nod, ['user:wave2']);
    const ap2 = handlers.get('parts.comboApply')({ id: '개별 포함' });
    assert.equal(ap2.ok, false);
    assert.match(ap2.message, /개별 wave2/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
});
