'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('../../app/main/parts/manifest');

const model3 = {
  Version: 3,
  FileReferences: {
    Moc: 'a.moc3', Textures: ['a.2048/texture_00.png'], Physics: 'a.physics3.json', Pose: 'a.pose3.json', DisplayInfo: 'a.cdi3.json',
    Expressions: [{ Name: 'smile', File: 'e/smile.exp3.json' }],
    Motions: { Idle: [{ File: 'motion/m01.motion3.json', FadeInTime: 0.5 }], TapBody: [{ File: 'motion/m09.motion3.json' }] },
  },
  Groups: [{ Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamEyeROpen'] }, { Target: 'Parameter', Name: 'LipSync', Ids: ['ParamMouthOpenY'] }],
  HitAreas: [{ Id: 'HitArea', Name: 'Body' }],
};

test('stripModel3: 외형 파일만 남기고 움직임·물리·포즈·표정·립싱크를 뺀다', () => {
  const s = M.stripModel3(model3);
  assert.deepStrictEqual(Object.keys(s.FileReferences).sort(), ['DisplayInfo', 'Moc', 'Textures']);
  assert.ok(!s.FileReferences.Physics && !s.FileReferences.Pose && !s.FileReferences.Motions && !s.FileReferences.Expressions);
  assert.deepStrictEqual(s.Groups.map((g) => g.Name), ['EyeBlink']);
  assert.deepStrictEqual(s.HitAreas, [{ Id: 'HitArea', Name: 'Body' }]);
  assert.throws(() => M.stripModel3({}));
});

test('model3References: 외형/모션/표정 참조를 나눈다', () => {
  const r = M.model3References(model3);
  assert.deepStrictEqual(r.appearance, ['a.moc3', 'a.2048/texture_00.png', 'a.cdi3.json']);
  assert.strictEqual(r.motions.length, 2);
  assert.strictEqual(r.motions[0].fadeIn, 0.5);
  assert.strictEqual(r.physics, 'a.physics3.json');
  assert.strictEqual(r.expressions[0].name, 'smile');
});

test('checkMocHeader: 매직과 버전', () => {
  assert.ok(M.checkMocHeader(Buffer.from([0x4d, 0x4f, 0x43, 0x33, 3, 0, 0, 0])).ok);
  assert.strictEqual(M.checkMocHeader(Buffer.from([0x4d, 0x4f, 0x43, 0x33, 3, 0, 0, 0])).versionName, '4.0');
  assert.ok(!M.checkMocHeader(Buffer.from('PNG?abcd')).ok);
  assert.ok(!M.checkMocHeader(Buffer.from([0x4d, 0x4f, 0x43, 0x33, 9, 0, 0, 0])).ok);
  assert.ok(!M.checkMocHeader(Buffer.from([1, 2])).ok);
});

test('checkPng: 서명과 크기', () => {
  const b = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(2048, 16); b.writeUInt32BE(1024, 20);
  assert.deepStrictEqual(M.checkPng(b), { ok: true, width: 2048, height: 1024 });
  assert.ok(!M.checkPng(Buffer.alloc(32)).ok);
});

test('isSafeRelPath: 폴더 밖·절대 경로 거부', () => {
  assert.ok(M.isSafeRelPath('a/b.png'));
  assert.ok(!M.isSafeRelPath('../x'));
  assert.ok(!M.isSafeRelPath('a/../../x'));
  assert.ok(!M.isSafeRelPath('C:\\x'));
  assert.ok(!M.isSafeRelPath('/x'));
  assert.ok(!M.isSafeRelPath(''));
});

function sampleAppearance(extra = {}) {
  return M.buildAppearanceManifest({
    id: 'test_app', model3: 'a.model3.json', moc: 'a.moc3', textures: ['t.png'],
    parameters: ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthOpenY', 'ParamMouthForm', 'ParamArmLA', 'ParamArmRA']
      .map((id) => ({ id, min: -1, max: 1, default: 0 })),
    parts: ['PartArmA', 'PartArmB'],
    measured: { extent: { minX: -0.2, maxX: 0.2, minY: -0.6, maxY: 0.6 }, feet: [0, -0.6], seat: [0, -0.1], legs: { R: {}, L: {} }, arms: { R: {}, L: {} }, head: { minX: -0.1, maxX: 0.1, minY: 0.3, maxY: 0.5 } },
    ...extra,
  });
}

test('buildAppearanceManifest: 역할·기능·기준점·검증', () => {
  const man = sampleAppearance();
  assert.strictEqual(man.schema, 'l2d-appearance/1');
  assert.strictEqual(man.roles['head.yaw'], 'ParamAngleX');
  assert.ok(man.capabilities.includes('blink'));
  assert.ok(man.capabilities.includes('walk.procedural'));
  assert.ok(man.capabilities.includes('lean.procedural'));
  assert.ok(!man.capabilities.includes('breath'));
  assert.deepStrictEqual(man.anchors.headCenter, [0, 0.4]);
  assert.deepStrictEqual(M.validateAppearanceManifest(man), []);
  const bad = { ...man, files: { ...man.files, textures: ['../../x.png'] } };
  assert.ok(M.validateAppearanceManifest(bad).some((e) => e.includes('텍스처')));
  assert.ok(M.validateAppearanceManifest(null).length);
});

test('validateMotionSet: 중복·경로·stateMap 검사', () => {
  const ms = { schema: 'l2d-motionset/1', id: 'x', motions: [{ id: 'a', file: 'ours/a.motion3.json', tags: ['wave'] }, { id: 'w', procedural: 'legs.walk', tags: ['walk'] }], stateMap: { wave: ['a'] } };
  assert.deepStrictEqual(M.validateMotionSet(ms), []);
  const bad = { ...ms, motions: [...ms.motions, { id: 'a', file: '../x', tags: [] }], stateMap: { idle: ['nope'] } };
  const errs = M.validateMotionSet(bad);
  assert.ok(errs.some((e) => e.includes('중복')));
  assert.ok(errs.some((e) => e.includes('경로')));
  assert.ok(errs.some((e) => e.includes('nope')));
});

test('motion3Meta: 세그먼트·점 개수(선형·베지어)', () => {
  const curves = [
    { Target: 'Parameter', Id: 'A', Segments: [0, 0, 0, 1, 1, 0, 2, 0] }, // 선형 2개 → 점 3
    { Target: 'Parameter', Id: 'B', Segments: [0, 0, 1, 0.3, 0, 0.6, 1, 1, 1] }, // 베지어 1개 → 점 4
  ];
  assert.deepStrictEqual(M.motion3Meta(curves), { CurveCount: 2, TotalSegmentCount: 3, TotalPointCount: 7 });
});

test('checkCompatibility: 완전/부분/설정 필요', () => {
  const app = sampleAppearance();
  const ms = {
    motions: [
      { id: 'ok', file: 'ok.json', tags: ['nod'], requires: ['ParamAngleY'] },
      { id: 'miss', file: 'miss.json', tags: ['wave'], requires: ['ParamArmRB'] },
      { id: 'walk', procedural: 'legs.walk', tags: ['walk'], requiresCapability: ['walk.procedural'] },
    ],
    stateMap: { nod: ['ok'], wave: ['miss'] },
  };
  const curves = { ok: { params: ['ParamAngleY'], parts: [] }, miss: { params: ['ParamArmRB'], parts: [] } };
  const r = M.checkCompatibility(app, ms, curves);
  assert.strictEqual(r.level, 'partial');
  assert.deepStrictEqual(r.disabled.map((d) => d.id), ['miss']);
  assert.ok(r.supportedTags.includes('walk') && r.supportedTags.includes('nod') && !r.supportedTags.includes('wave'));
  assert.strictEqual(r.states.wave, 'fallback');
  const full = M.checkCompatibility(app, { motions: [ms.motions[0], ms.motions[2]], stateMap: {} }, curves);
  assert.strictEqual(full.level, 'full');
  const noFace = sampleAppearance({ parameters: [{ id: 'Foo', min: 0, max: 1, default: 0 }] });
  assert.strictEqual(M.checkCompatibility(noFace, ms, curves).level, 'needs-setup');
});
