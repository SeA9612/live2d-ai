'use strict';
// 실제 원본(히요리)과 Core가 있을 때만 도는 가져오기 시험. 임시 폴더에만 쓴다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const imp = require('../../app/main/parts/importer');
const M = require('../../app/main/parts/manifest');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = process.env.LIVE2D_AI_MODEL_SRC || path.resolve(ROOT, '..', '자료', '모델', 'hiyori_ko', 'hiyori_pro', 'runtime');
const CORE = path.join(ROOT, 'vendor', 'cubism', 'Core', 'live2dcubismcore.js');
const skip = !fs.existsSync(SRC) || !fs.existsSync(CORE) ? '원본 모델 또는 Cubism Core 없음' : false;

test('히요리 가져오기: 외형만 복사, 측정값·기준점·호환 검사', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-parts-'));
  try {
    const man = await imp.importAppearance({ srcDir: SRC, id: 'hiyori_pro', partsDir: dir, vendorDir: path.join(ROOT, 'vendor') });
    const ad = path.join(dir, '외형', 'hiyori_pro');
    assert.ok(fs.existsSync(path.join(ad, 'hiyori_pro_t11.moc3')));
    assert.ok(!fs.readdirSync(ad).some((f) => f.includes('physics') || f.includes('pose') || f === 'motion'), '움직임 파일이 외형에 섞이면 안 됨');
    const m3 = JSON.parse(fs.readFileSync(path.join(ad, man.model3), 'utf8'));
    assert.ok(!m3.FileReferences.Motions && !m3.FileReferences.Physics);
    assert.deepStrictEqual(M.validateAppearanceManifest(man), []);
    assert.strictEqual(man.parameters.length, 70);
    assert.ok(man.capabilities.includes('walk.procedural'));
    assert.ok(man.hitRegions.some((r) => r.id === 'head'));
    // 다리 관절 측정값이 분석 문서 근사치(±0.03)와 맞는지
    const R = man.measured.legs.R;
    assert.ok(Math.abs(R.knee[1] - -0.27) < 0.03 && Math.abs(R.ankle[1] - -0.56) < 0.03, JSON.stringify(R));
    const ms = imp.importMotionSet({ srcDir: SRC, id: 'hiyori_pro_basic', appearanceId: 'hiyori_pro', partsDir: dir });
    assert.ok(ms.motions.some((x) => x.id === 'tap_body' && x.file.startsWith('origin/')));
    assert.ok(ms.motions.some((x) => x.id === 'wave' && x.file.startsWith('ours/')));
    assert.ok(ms.physics && ms.pose);
    const ex = imp.importExpressions({ id: 'hiyori_pro_basic', partsDir: dir, srcDir: SRC });
    for (const n of ['joy', 'surprise', 'worry', 'regret', 'neutral', 'shy', 'angry']) assert.ok(ex.expressions.some((e) => e.name === n), n);
    const curves = {};
    for (const x of ms.motions) if (x.file) curves[x.id] = M.motionCurveTargets(JSON.parse(fs.readFileSync(path.join(dir, '움직임', 'hiyori_pro_basic', x.file), 'utf8')));
    const c = M.checkCompatibility(man, ms, curves, ex);
    assert.strictEqual(c.level, 'full', JSON.stringify(c.disabled));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
