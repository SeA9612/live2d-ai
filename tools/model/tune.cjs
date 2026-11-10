#!/usr/bin/env node
'use strict';
// 정점 변형 조정값 보기·바꾸기(appearance.json의 tuning). 앱 실행 중이면 외형을 다시 고르면 반영된다.
// 사용: node tools/model/tune.cjs <외형 id>                 → 현재 값 출력
//       node tools/model/tune.cjs <외형 id> sit.thighScale=0.5 walk.lift=0.05
//       node tools/model/tune.cjs <외형 id> --reset           → 기본값으로
// 결과 확인: node_modules\.bin\electron.cmd tools/model/snap.cjs <출력 폴더>
const fs = require('fs');
const path = require('path');
const { defaultTuning } = require('../../app/main/parts/manifest');

const [id, ...args] = process.argv.slice(2);
if (!id) { console.log('사용: node tools/model/tune.cjs <외형 id> [키=값 ...] [--reset]'); process.exit(1); }
const file = path.resolve(__dirname, '..', '..', 'parts', '외형', id, 'appearance.json');
const man = JSON.parse(fs.readFileSync(file, 'utf8'));
let t = args.includes('--reset') ? defaultTuning() : (man.tuning || defaultTuning());
let changed = args.includes('--reset');
for (const a of args.filter((x) => x.includes('='))) {
  const [k, v] = a.split('=');
  const keys = k.split('.');
  let o = t;
  for (const kk of keys.slice(0, -1)) { o[kk] = o[kk] || {}; o = o[kk]; }
  const num = Number(v);
  if (!Number.isFinite(num)) { console.error(`숫자가 아님: ${a}`); process.exit(1); }
  o[keys[keys.length - 1]] = num;
  changed = true;
}
if (changed) {
  man.tuning = t;
  fs.writeFileSync(file, JSON.stringify(man, null, 2));
  console.log('저장함:', file);
}
console.log(JSON.stringify(t, null, 2));
