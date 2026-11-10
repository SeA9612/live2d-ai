'use strict';
// 부위 판정: 사각형이 아니라 변형 후 실제 메시 삼각형 안에 점이 있는지 본다.
// regions: appearance.json hitRegions [{id, drawables[], padding?, priority}]

function inTri(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

// 정점·인덱스로 점이 메시 안에 있는지(pad: 경계 여유, 단위)
function meshContains(v, idx, x, y, pad = 0) {
  if (!v || !v.length) return false;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i + 1 < v.length; i += 2) {
    if (v[i] < minX) minX = v[i]; if (v[i] > maxX) maxX = v[i];
    if (v[i + 1] < minY) minY = v[i + 1]; if (v[i + 1] > maxY) maxY = v[i + 1];
  }
  if (x < minX - pad || x > maxX + pad || y < minY - pad || y > maxY + pad) return false;
  if (!idx || !idx.length) return true; // 인덱스가 없으면 범위로 판정
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t] * 2, b = idx[t + 1] * 2, c = idx[t + 2] * 2;
    if (inTri(x, y, v[a], v[a + 1], v[b], v[b + 1], v[c], v[c + 1])) return true;
  }
  // 여유가 있으면 범위 안쪽도 인정(작은 부위 클릭 편의)
  return pad > 0 && x >= minX && x <= maxX && y >= minY && y <= maxY;
}

// getMesh(id) → { v, idx, visible } 또는 null
function hitRegion(regions, getMesh, x, y) {
  const sorted = (regions || []).slice().sort((a, b) => (b.priority || 0) - (a.priority || 0));
  for (const r of sorted) {
    for (const id of r.drawables || []) {
      const m = getMesh(id);
      if (!m || m.visible === false) continue;
      if (meshContains(m.v, m.idx, x, y, r.padding || 0)) return r.id;
    }
  }
  return null;
}

module.exports = { inTri, meshContains, hitRegion };
