'use strict';
// Node(메인 프로세스)에서 Cubism Core를 읽어 moc3를 측정한다. 그리기는 하지 않는다.
// Core는 vendor/cubism/Core에 있어야 하며, 없으면 null을 돌려준다(측정 생략).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let corePromise = null;

// Core 위치 후보: 실행 폴더 vendor → 앱 코드 옆 vendor(개발) → 렌더러 빌드 결과(dist)
// (LIVE2D_AI_BASE로 실행 폴더를 바꿔도 Core를 찾도록)
function coreCandidates(vendorDir) {
  if (process.env.LIVE2D_AI_NO_CORE) return []; // 시험용: Core 없는 환경 흉내
  const appRoot = path.resolve(__dirname, '..', '..', '..');
  const list = [];
  if (vendorDir) list.push(path.join(vendorDir, 'cubism', 'Core', 'live2dcubismcore.js'));
  list.push(path.join(appRoot, 'vendor', 'cubism', 'Core', 'live2dcubismcore.js'));
  list.push(path.join(appRoot, 'app', 'renderer', 'character', 'dist', 'live2dcubismcore.min.js'));
  if (process.resourcesPath) list.push(path.join(process.resourcesPath, 'vendor', 'cubism', 'Core', 'live2dcubismcore.js'));
  return list;
}

function loadCore(vendorDir) {
  if (corePromise) return corePromise;
  corePromise = new Promise((resolve) => {
    const file = coreCandidates(vendorDir).find((f) => fs.existsSync(f));
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { resolve(null); return; }
    // 브라우저처럼 보이게 해서 Node 전용 분기(process.on 등록)를 피한다
    const sandbox = {
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, WebAssembly, performance, TextDecoder, atob,
      document: { currentScript: null }, location: { href: 'file:///core/' },
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    try {
      vm.createContext(sandbox);
      vm.runInContext(`${src}\n;this.Live2DCubismCore = Live2DCubismCore;`, sandbox, { filename: 'live2dcubismcore.js' });
    } catch (err) {
      console.warn('[parts] Core 불러오기 실패', err.message);
      resolve(null);
      return;
    }
    const C = sandbox.Live2DCubismCore;
    // WASM 초기화가 비동기라 Moc 생성이 될 때까지 잠깐 기다린다
    const started = Date.now();
    const tick = () => {
      try {
        if (C.Version && C.Version.csmGetVersion() > 0) { resolve(C); return; }
      } catch { /* 아직 준비 안 됨 */ }
      if (Date.now() - started > 5000) { resolve(null); return; }
      setTimeout(tick, 20);
    };
    tick();
  });
  return corePromise;
}

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// moc3를 기본 파라미터로 한 번 계산하고 파라미터·파츠·drawable 정보를 돌려준다.
// 좌표: Core 단위, y 위(+)
async function measureMoc(vendorDir, mocFile) {
  const C = await loadCore(vendorDir);
  if (!C) return null;
  const buf = fs.readFileSync(mocFile);
  const ab = toArrayBuffer(buf);
  if (C.Moc.hasMocConsistency && !C.Moc.hasMocConsistency(ab)) throw new Error('moc3 내부 구조가 손상됨');
  const moc = C.Moc.fromArrayBuffer(ab);
  if (!moc) throw new Error('moc3를 읽지 못함(Core가 지원하지 않는 버전일 수 있음)');
  const model = C.Model.fromMoc(moc);
  if (!model) throw new Error('모델 생성 실패');
  try {
    model.update();
    const p = model.parameters;
    const parameters = [];
    for (let i = 0; i < p.count; i++) {
      parameters.push({ id: p.ids[i], min: p.minimumValues[i], max: p.maximumValues[i], default: p.defaultValues[i] });
    }
    const parts = Array.from(model.parts.ids);
    const d = model.drawables;
    const drawables = [];
    for (let i = 0; i < d.count; i++) {
      const v = d.vertexPositions[i];
      drawables.push({ id: d.ids[i], index: i, texture: d.textureIndices[i], parentPart: d.parentPartIndices[i], vertices: Array.from(v) });
    }
    const ci = model.canvasinfo;
    return {
      coreVersion: C.Version.csmGetVersion(),
      mocVersion: C.Version.csmGetMocVersion ? C.Version.csmGetMocVersion(ab) : null,
      canvas: { widthPx: ci.CanvasWidth, heightPx: ci.CanvasHeight, pixelsPerUnit: ci.PixelsPerUnit, originPx: [ci.CanvasOriginX, ci.CanvasOriginY] },
      parameters, parts, drawables,
    };
  } finally {
    try { model.release(); } catch { /* 무시 */ }
    try { moc._release(); } catch { /* 무시 */ }
  }
}

module.exports = { loadCore, measureMoc, coreCandidates };
