'use strict';
// 저장 위치가 사라진 화면이면 기본 화면 오른쪽 아래로 복구되는지 실제 실행으로 확인
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

module.exports = async function run(ctx) {
  await new Promise((r) => setTimeout(r, 1500));
  const W = ctx.modules.window;
  const b = W.getCharacterWindow().getBounds();
  const prim = W.getDisplays().find((d) => d.primary);
  const expect = { x: prim.workArea.x + prim.workArea.width - b.width, y: prim.workArea.y + prim.workArea.height - Math.round(W.anchors().feet.y) };
  const ok = b.x === expect.x && b.y === expect.y && W.getCharacterWindow().isVisible();
  const out = { name: '사라진 화면 저장값 → 기본 화면 오른쪽 아래', ok, bounds: b, expect };
  console.log(`[e2e] ${ok ? 'OK ' : 'FAIL'} ${JSON.stringify(out)}`);
  if (process.env.L2D_E2E_OUT) fs.writeFileSync(path.join(process.env.L2D_E2E_OUT, 'restore.json'), JSON.stringify(out, null, 2));
  setTimeout(() => app.quit(), 200);
};
