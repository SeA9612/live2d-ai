'use strict';
// 좌표 계산(순수 함수). Electron 없이 테스트한다.
// display: { id, bounds:{x,y,width,height}, workArea:{...}, scaleFactor, primary? }

const right = (r) => r.x + r.width;
const bottom = (r) => r.y + r.height;

function contains(r, p) {
  return p.x >= r.x && p.x < right(r) && p.y >= r.y && p.y < bottom(r);
}

function intersectArea(a, b) {
  const w = Math.min(right(a), right(b)) - Math.max(a.x, b.x);
  const h = Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

const clamp = (v, lo, hi) => (hi < lo ? lo : Math.min(hi, Math.max(lo, v)));

// 번호 매기기용 정렬(0번 = "1번 모니터"). Windows 디스플레이 번호(number, \\.\DISPLAYn)를 모두 알면 그 순서,
// 모르면 주 모니터 먼저, 나머지는 왼쪽→오른쪽·위→아래. (2026-11-11 재검증 F7: Windows 설정 번호와 맞춤)
function sortDisplays(displays) {
  const all = displays.every((d) => Number.isFinite(d.number)) && new Set(displays.map((d) => d.number)).size === displays.length;
  if (all) return [...displays].sort((a, b) => a.number - b.number);
  return [...displays].sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0) || a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
}

// 모니터 이름(명령 답·설정 화면 공통): "1번 모니터(주 모니터)"
function displayLabel(sorted, i) {
  const d = sorted[i];
  return d ? `${i + 1}번 모니터${d.primary ? '(주 모니터)' : ''}` : '';
}

function displayAt(displays, p) {
  return displays.find((d) => contains(d.bounds, p)) || null;
}

// 점에서 가장 가까운 화면
function nearestDisplay(displays, p) {
  let best = null, bestD = Infinity;
  for (const d of displays) {
    const cx = clamp(p.x, d.bounds.x, right(d.bounds) - 1);
    const cy = clamp(p.y, d.bounds.y, bottom(d.bounds) - 1);
    const dist = (cx - p.x) ** 2 + (cy - p.y) ** 2;
    if (dist < bestD) { bestD = dist; best = d; }
  }
  return best;
}

// 사각형과 가장 많이 겹치는 화면
function displayForRect(displays, r) {
  let best = null, bestA = 0;
  for (const d of displays) {
    const a = intersectArea(d.bounds, r);
    if (a > bestA) { bestA = a; best = d; }
  }
  return best || nearestDisplay(displays, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
}

// 두 화면이 좌우로 맞닿았는지. 맞닿았으면 공유 경계 정보.
function sharedEdge(a, b) {
  const yMin = Math.max(a.bounds.y, b.bounds.y);
  const yMax = Math.min(bottom(a.bounds), bottom(b.bounds));
  if (yMax <= yMin) return null;
  if (right(a.bounds) === b.bounds.x) return { x: b.bounds.x, yMin, yMax, dir: 'right' };
  if (right(b.bounds) === a.bounds.x) return { x: a.bounds.x, yMin, yMax, dir: 'left' };
  return null;
}

// 좌우로 이어진 화면을 따라 걷는 경로(id 배열). 이어지지 않으면 null.
function findDisplayPath(displays, fromId, toId) {
  if (fromId === toId) return [fromId];
  const byId = new Map(displays.map((d) => [d.id, d]));
  if (!byId.has(fromId) || !byId.has(toId)) return null;
  const prev = new Map([[fromId, null]]);
  const queue = [fromId];
  while (queue.length) {
    const cur = queue.shift();
    for (const d of displays) {
      if (prev.has(d.id) || !sharedEdge(byId.get(cur), d)) continue;
      prev.set(d.id, cur);
      if (d.id === toId) {
        const path = [toId];
        let p = cur;
        while (p !== null) { path.unshift(p); p = prev.get(p); }
        return path;
      }
      queue.push(d.id);
    }
  }
  return null;
}

// 발이 작업 영역 바닥에 닿도록 하는 창의 y
function groundWindowY(workArea, feetY) {
  return bottom(workArea) - feetY;
}

// 화면 모서리에 둘 때 창의 왼쪽 위 좌표
function cornerWindowPos(workArea, size, corner = 'bottom-right', margin = 0) {
  const [v, h] = String(corner).split('-');
  let x;
  if (h === 'left') x = workArea.x + margin;
  else if (h === 'center') x = workArea.x + Math.round((workArea.width - size.width) / 2);
  else x = right(workArea) - size.width - margin;
  const y = v === 'top' ? workArea.y + margin : bottom(workArea) - size.height;
  return { x, y };
}

// 창 사각형이 충분히 보이는지(면적 기준)
function visibleRatio(displays, r) {
  const total = r.width * r.height;
  if (!total) return 0;
  let seen = 0;
  for (const d of displays) seen += intersectArea(d.workArea, r);
  return Math.min(1, seen / total);
}

// 저장된 위치 복원. 화면이 없거나 화면 밖이면 기본 화면 오른쪽 아래.
function restorePosition(saved, displays, size, minVisible = 0.5) {
  const primary = displays.find((d) => d.primary) || displays[0];
  const fallback = () => {
    const p = cornerWindowPos(primary.workArea, size, 'bottom-right');
    return { x: p.x, y: p.y, displayId: primary.id, recovered: true };
  };
  if (!saved || typeof saved.x !== 'number' || typeof saved.y !== 'number') return fallback();
  if (saved.displayId != null && !displays.some((d) => d.id === saved.displayId)) return fallback();
  const r = { x: saved.x, y: saved.y, width: size.width, height: size.height };
  if (visibleRatio(displays, r) < minVisible) return fallback();
  const d = displayForRect(displays, r);
  return { x: saved.x, y: saved.y, displayId: d.id, recovered: false };
}

// 전체화면 판정: 창이 모니터 전체를 덮는가(물리 픽셀, 허용 오차 2px)
function coversMonitor(winRect, monRect, tol = 2) {
  if (!winRect || !monRect) return false;
  return winRect.x <= monRect.x + tol && winRect.y <= monRect.y + tol
    && right(winRect) >= right(monRect) - tol && bottom(winRect) >= bottom(monRect) - tol;
}

// 진짜 전체화면인가. 작업 표시줄 없는 모니터에서는 '최대화'도 모니터를 다 덮으므로
// 제목 표시줄이 있거나 최대화 상태면 전체화면으로 보지 않는다.
const WS_CAPTION = 0x00C00000;
function isFullscreenWindow({ rect, monitor, style = 0, zoomed = false }) {
  if (zoomed) return false;
  if ((style & WS_CAPTION) === WS_CAPTION) return false;
  return coversMonitor(rect, monitor);
}

// 물리 픽셀 ↔ DIP. maps: [{ dip: display.bounds, phys: 물리 bounds, scaleFactor }]
function physToDipRect(maps, r) {
  const m = mapFor(maps, r, 'phys');
  if (!m) return { ...r };
  const s = m.scaleFactor;
  return {
    x: Math.round(m.dip.x + (r.x - m.phys.x) / s),
    y: Math.round(m.dip.y + (r.y - m.phys.y) / s),
    width: Math.round(r.width / s),
    height: Math.round(r.height / s),
  };
}

function dipToPhysRect(maps, r) {
  const m = mapFor(maps, r, 'dip');
  if (!m) return { ...r };
  const s = m.scaleFactor;
  return {
    x: Math.round(m.phys.x + (r.x - m.dip.x) * s),
    y: Math.round(m.phys.y + (r.y - m.dip.y) * s),
    width: Math.round(r.width * s),
    height: Math.round(r.height * s),
  };
}

function mapFor(maps, r, key) {
  if (!maps || !maps.length) return null;
  let best = null, bestA = -1;
  for (const m of maps) {
    const a = intersectArea(m[key], r);
    if (a > bestA) { bestA = a; best = m; }
  }
  if (bestA > 0) return best;
  const c = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  return nearestDisplay(maps.map((m) => ({ ...m, bounds: m[key] })), c);
}

// 돌아다닐 목표(발 x). rand: 0~1 함수. allowCross면 다른 화면도 고른다.
function pickRoamTarget(displays, curId, feetX, rand, opts = {}) {
  const { allowCross = true, crossChance = 0.2, minDist = 150, margin = 60 } = opts;
  const cur = displays.find((d) => d.id === curId) || displays[0];
  let target = cur;
  if (allowCross && displays.length > 1 && rand() < crossChance) {
    const others = displays.filter((d) => d.id !== cur.id);
    target = others[Math.floor(rand() * others.length) % others.length];
  }
  const wa = target.workArea;
  const lo = wa.x + margin, hi = right(wa) - margin;
  let x = lo + rand() * Math.max(0, hi - lo);
  if (target.id === cur.id && Math.abs(x - feetX) < minDist) {
    // 너무 가까우면 반대쪽으로 민다
    x = feetX + (x >= feetX ? minDist : -minDist);
    if (x > hi || x < lo) x = feetX + (x > feetX ? -minDist : minDist);
    x = clamp(x, lo, hi);
  }
  return { displayId: target.id, x: Math.round(x) };
}

// 창이 덜 덮인 쪽(왼/오른쪽 절반)
function emptierSide(workArea, rects) {
  const mid = workArea.x + workArea.width / 2;
  const L = { x: workArea.x, y: workArea.y, width: mid - workArea.x, height: workArea.height };
  const R = { x: mid, y: workArea.y, width: right(workArea) - mid, height: workArea.height };
  let l = 0, r = 0;
  for (const w of rects) { l += intersectArea(L, w); r += intersectArea(R, w); }
  return l <= r ? 'left' : 'right';
}

// 창 크기가 바뀌면 기준점도 비율대로
function scaleAnchors(anchors, from, to) {
  if (!anchors || !from || !from.width || !from.height) return anchors;
  const sx = to.width / from.width, sy = to.height / from.height;
  const out = {};
  for (const [k, p] of Object.entries(anchors)) {
    if (p && typeof p.x === 'number') out[k] = { x: p.x * sx, y: p.y * sy };
  }
  return out;
}

// 창이 그 점에서 앞(z가 더 작은 = 더 위) 창에 가려졌는지. list: 추적기 listWindows 결과(z 0 = 맨 앞)
function occludedAt(list, win, p) {
  const z = win.z == null ? 0 : win.z;
  return (list || []).some((w) => w.hwnd !== win.hwnd && w.rect && !w.minimized && (w.z == null ? 0 : w.z) < z && contains(w.rect, p));
}

// 창 위 가장자리의 [x0, x1] 구간(캐릭터가 앉을 자리)이 보이는지: 가운데 점이 보이고, 세 점 중 두 점 이상 보이면 true
function topEdgeVisible(list, win, x0, x1) {
  const r = win.rect;
  const a = Math.max(r.x + 1, Math.min(x0, x1)), b = Math.min(right(r) - 1, Math.max(x0, x1));
  if (b < a) return false;
  const y = r.y + 1;
  const mid = (a + b) / 2;
  if (occludedAt(list, win, { x: mid, y })) return false;
  return [a, b].filter((x) => !occludedAt(list, win, { x, y })).length >= 1;
}

module.exports = {
  occludedAt, topEdgeVisible, displayLabel,
  contains, intersectArea, clamp, sortDisplays, displayAt, nearestDisplay, displayForRect,
  sharedEdge, findDisplayPath, groundWindowY, cornerWindowPos, visibleRatio, restorePosition,
  coversMonitor, isFullscreenWindow, physToDipRect, dipToPhysRect, pickRoamTarget, emptierSide, scaleAnchors,
  right, bottom,
};
