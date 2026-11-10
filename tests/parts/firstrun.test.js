'use strict';
// 회귀: 첫 실행·두 번째 실행 모두 parts.load에 움직임 묶음(모션·물리·포즈)이 들어가야 한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { runOnce, tmpBase, SRC } = require('./firstrun.helper');

const skip = fs.existsSync(SRC) ? false : '원본 모델 없음';

function checkInfo(info, label) {
  assert.ok(info && info.appearance, `${label}: 외형 없음`);
  assert.ok(info.motionSet, `${label}: motionSet 비어 있음`);
  const ms = info.motionSet.manifest;
  assert.ok(ms.motions.length >= 20, `${label}: 모션 ${ms.motions.length}개`);
  assert.ok(ms.physics && ms.pose, `${label}: 물리/포즈 없음`);
  for (const f of [ms.physics, ms.pose, ...ms.motions.filter((m) => m.file).map((m) => m.file)]) {
    assert.ok(fs.existsSync(path.join(info.motionSet.dir, f)), `${label}: 파일 없음 ${f}`);
  }
  const disabled = (info.compat.disabled || []).map((d) => d.id);
  assert.deepStrictEqual(disabled, [], `${label}: 꺼진 모션 ${disabled.join(',')}`);
  assert.ok(info.expressions && info.expressions.expressions.length >= 7, `${label}: 표정 없음`);
}

test('첫 실행과 두 번째 실행: parts.load에 모션·물리·포즈가 모두 있다', { skip }, async () => {
  const base = tmpBase();
  try {
    const r1 = await runOnce(base);
    checkInfo(r1.info, '첫 실행 loadInfo');
    assert.ok(r1.loads.length >= 1);
    for (const ev of r1.loads) checkInfo(ev, '첫 실행 parts.load'); // 등록 전 미완성 정보가 나가면 안 됨
    const r2 = await runOnce(base);
    checkInfo(r2.info, '두 번째 실행 loadInfo');
    for (const ev of r2.loads) checkInfo(ev, '두 번째 실행 parts.load');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
