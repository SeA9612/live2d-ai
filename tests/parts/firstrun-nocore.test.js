'use strict';
// 회귀: Cubism Core를 못 찾는 실행 폴더(LIVE2D_AI_BASE 변경 등)에서도 파라미터 목록을 cdi3로 채워
// 호환 검사가 모션·포즈를 끄지 않아야 한다(이전엔 파라미터 0개 → 모든 모션 꺼짐 → "모션 0").
process.env.LIVE2D_AI_NO_CORE = '1';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { runOnce, tmpBase, SRC } = require('./firstrun.helper');

const skip = fs.existsSync(SRC) ? false : '원본 모델 없음';

test('Core 없이 첫 실행: cdi3로 파라미터 70개, 모션·포즈 꺼지지 않음', { skip }, async () => {
  const base = tmpBase();
  try {
    const { info } = await runOnce(base);
    const man = info.appearance.manifest;
    assert.strictEqual(man.parameters.length, 70);
    assert.ok(man.parts.includes('PartArmA'));
    assert.strictEqual(man.measured, null);
    assert.ok(info.motionSet && info.motionSet.manifest.motions.length >= 20);
    assert.deepStrictEqual((info.compat.disabled || []).map((d) => d.id), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
