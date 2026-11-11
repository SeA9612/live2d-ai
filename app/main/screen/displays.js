'use strict';
// 모니터 번호(사용자 결정): 주 모니터가 1번, 나머지는 Windows 디스플레이 번호 순.
// 창 모듈(ctx.modules.window.getDisplays — geometry.sortDisplays 순서)이 있으면 그 순서를 그대로 쓰고,
// 없으면 주 모니터 먼저 → Windows 번호(number) → 좌표 순.
function orderDisplays(raw, winOrder) {
  let list = raw;
  if (Array.isArray(winOrder) && winOrder.length) {
    const pos = new Map(winOrder.map((d, i) => [d.id, i]));
    if (raw.every((d) => pos.has(d.id))) list = [...raw].sort((a, b) => pos.get(a.id) - pos.get(b.id));
    else list = fallback(raw);
  } else list = fallback(raw);
  return list.map((d, i) => ({
    ...d,
    index: i + 1,
    name: `${i + 1}번 모니터${d.primary ? ' (주 모니터)' : ''} — ${d.size.width}×${d.size.height}${d.scaleFactor !== 1 ? ` @${Math.round(d.scaleFactor * 100)}%` : ''}`,
  }));
}

function fallback(raw) {
  const num = (d) => (Number.isFinite(d.number) ? d.number : Infinity);
  return [...raw].sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0)
    || num(a) - num(b) || a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
}

module.exports = { orderDisplays };
