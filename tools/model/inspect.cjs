#!/usr/bin/env node
'use strict';
// moc3 측정 도구: drawable 목록·범위·다리/팔 관절 측정값을 출력한다.
// 사용: node tools/model/inspect.cjs <moc3 경로> [--json] [--ids ArtMesh101,ArtMesh102] [--rig <appearance.json>]
// Core는 vendor/cubism/Core에서 읽는다(라이선스상 저장소에 없음).
const path = require('path');
const fs = require('fs');
const { measureMoc } = require('../../app/main/parts/core-node');
const rig = require('../../app/main/parts/rig');

async function main() {
  const args = process.argv.slice(2);
  const moc = args.find((a) => !a.startsWith('--') && a.endsWith('.moc3'));
  if (!moc) {
    console.log('사용: node tools/model/inspect.cjs <moc3> [--json] [--ids a,b] [--rig appearance.json]');
    process.exit(1);
  }
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const root = path.resolve(__dirname, '..', '..');
  const m = await measureMoc(path.join(root, 'vendor'), moc);
  if (!m) { console.error('Core를 불러오지 못했습니다(vendor/cubism/Core 확인)'); process.exit(2); }
  const ids = opt('--ids') ? opt('--ids').split(',') : null;
  const rows = m.drawables
    .filter((d) => !ids || ids.includes(d.id))
    .map((d) => {
      const b = rig.bbox(d.vertices);
      return { id: d.id, part: m.parts[d.parentPart], tex: d.texture, verts: d.vertices.length / 2, x0: b.minX, y0: b.minY, x1: b.maxX, y1: b.maxY };
    });
  let rigOut = null;
  const rigFile = opt('--rig');
  if (rigFile) {
    const man = JSON.parse(fs.readFileSync(rigFile, 'utf8'));
    rigOut = rig.measureRig(m.drawables, man.rig);
  } else {
    const preset = rig.findPreset(m.drawables.map((d) => d.id));
    if (preset) rigOut = rig.measureRig(m.drawables, preset.rig);
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ canvas: m.canvas, coreVersion: m.coreVersion, mocVersion: m.mocVersion, drawables: rows, rig: rigOut }, null, 2));
    return;
  }
  console.log(`Core ${m.coreVersion}  moc버전 ${m.mocVersion}  캔버스 ${m.canvas.widthPx}x${m.canvas.heightPx} PPU ${m.canvas.pixelsPerUnit}`);
  console.log(`파라미터 ${m.parameters.length}  파츠 ${m.parts.length}  drawable ${m.drawables.length}`);
  const all = rig.bbox(m.drawables.flatMap((d) => d.vertices));
  console.log(`전체 범위(y 위+): x ${all.minX.toFixed(3)}~${all.maxX.toFixed(3)}  y ${all.minY.toFixed(3)}~${all.maxY.toFixed(3)}`);
  for (const r of rows) {
    console.log(`${r.id.padEnd(40)} ${String(r.part).padEnd(16)} t${r.tex} v${String(r.verts).padStart(3)}  x ${r.x0.toFixed(3)}~${r.x1.toFixed(3)}  y ${r.y0.toFixed(3)}~${r.y1.toFixed(3)}`);
  }
  if (rigOut) console.log('\n관절 측정값(Core 단위, y 위+):\n' + JSON.stringify(rigOut, null, 1));
}

main().catch((err) => { console.error(err); process.exit(1); });
