// 캐릭터 창 렌더러 진입점. 창 크기에 맞춰 모델을 그리고, 메인과 이벤트를 주고받는다.
// 연결: docs/설계/00-연결규칙.md, docs/teams/01-02-외형-움직임.md, docs/teams/03-바탕화면표시.md
import { startFramework, CharModel } from './live2d.js';
import { loadModelFiles } from './loader.js';
import { Behavior } from './behavior.js';
import { Locomotion } from './locomotion.js';
import { UI } from './ui.js';
import G from './gait.js';
import H from './hit.js';
import RIG from '../../../main/parts/rig.js';
import MF from '../../../main/parts/manifest.js';

const api = window.live2dai;
const canvas = document.getElementById('stage');
const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: false, depth: false, stencil: false });
const ui = new UI();

const S = {
  info: null, model: null, beh: null, loco: null, man: null, motionSet: null,
  loading: 0, ready: false,
  W: 0, H: 0, dpr: 1, ppu: 1, feetU: [0, -0.67], feetDip: [0, 0], ext: null,
  aff: [1, 0, 0, 1, 0, 0], body: { dx: 0, dy: 0, rot: 0 }, flip: false,
  mouse: { x: -1, y: -1, moved: false, inside: false }, hover: false,
  drag: null, localDrag: false, alphaEvery: 0, lastAlpha: 0,
  cursor: null, lastWin: null, winV: { x: 0, y: 0 },
  fps: { n: 0, t0: performance.now(), value: 0, cpuMs: 0 },
  capsSent: '', poseState: 'stand', charState: 'idle',
};
window.__l2d = S; // 개발 도구용

if (!gl) {
  console.error('WebGL2를 쓸 수 없습니다');
  api.emit('renderer.error', { message: 'WebGL2 없음' });
}

// ───── 배치(모델 단위 → 창 DIP → NDC) ─────
function resize() {
  S.W = window.innerWidth; S.H = window.innerHeight; S.dpr = window.devicePixelRatio || 1;
  const w = Math.round(S.W * S.dpr), h = Math.round(S.H * S.dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  computeFit();
}

function computeFit() {
  const man = S.man;
  const fit = (man && man.tuning && man.tuning.fit) || { heightFrac: 0.72, feetFrac: 0.97 };
  const ext = (man && man.measured && man.measured.extent) || { minX: -0.2, maxX: 0.2, minY: -0.67, maxY: 0.6 };
  S.ext = ext;
  S.ppu = (S.H * Math.min(fit.heightFrac, 0.8)) / (ext.maxY - ext.minY);
  S.feetU = (man && man.anchors && man.anchors.feet) || [0, ext.minY];
  S.feetDip = [S.W / 2, S.H * fit.feetFrac];
  sendCapabilities(true);
}

// 몸 변환(기울기·이동·반전) 후 창 DIP
function toDip(x, y, body = S.body, flip = S.flip) {
  const [fx, fy] = S.feetU;
  const c = Math.cos(body.rot * G.DEG), s = Math.sin(body.rot * G.DEG);
  let qx = fx + (x - fx) * c - (y - fy) * s + body.dx;
  const qy = fy + (x - fx) * s + (y - fy) * c + body.dy;
  if (flip) qx = 2 * fx - qx;
  return [S.feetDip[0] + (qx - fx) * S.ppu, S.feetDip[1] - (qy - fy) * S.ppu];
}

// 창 DIP → 모델 단위(판정용 역변환)
function toModel(px, py) {
  const [fx, fy] = S.feetU;
  let qx = fx + (px - S.feetDip[0]) / S.ppu;
  const qy = fy - (py - S.feetDip[1]) / S.ppu;
  if (S.flip) qx = 2 * fx - qx;
  const b = S.body;
  const x0 = qx - b.dx - fx, y0 = qy - b.dy - fy;
  const c = Math.cos(-b.rot * G.DEG), s = Math.sin(-b.rot * G.DEG);
  return [fx + x0 * c - y0 * s, fy + x0 * s + y0 * c];
}

function affine() {
  const f = (x, y) => { const [dx, dy] = toDip(x, y); return [(dx / S.W) * 2 - 1, 1 - (dy / S.H) * 2]; };
  const o = f(0, 0), ex = f(1, 0), ey = f(0, 1);
  return [ex[0] - o[0], ex[1] - o[1], ey[0] - o[0], ey[1] - o[1], o[0], o[1]];
}

// ───── 불러오기 ─────
async function load(info) {
  const key = JSON.stringify(info && [info.reason, info.appearance && info.appearance.id, info.appearance && info.appearance.manifest.importedAt,
    info.motionSet && info.motionSet.id, info.motionSet && info.motionSet.manifest.importedAt, info.appearance && info.appearance.manifest.tuning,
    info.expressionsId || null, info.overridesKey || null]); // 표정 묶음·개별 배정만 바꾼 조합도 다시 불러온다
  if (key === S.loadKey) return; // 같은 내용 중복 알림
  S.loadKey = key;
  S.leanElbowU = null;
  S.floorFeetU = null;
  const my = ++S.loading;
  S.info = info;
  if (S.model) { S.model.dispose(); S.model = null; S.ready = false; }
  if (!info || !info.appearance) {
    S.man = null;
    ui.setNoAppearance((info && info.reason) || '등록된 외형 없음');
    computeFit();
    placeUi();
    sendCapabilities(true);
    return;
  }
  ui.setNoAppearance(null);
  try {
    startFramework();
    const files = await loadModelFiles(info);
    if (my !== S.loading) return;
    const m = new CharModel();
    m.setup(gl, files);
    S.model = m;
    S.man = completeManifest(info.appearance.manifest, m);
    S.motionSet = info.motionSet ? info.motionSet.manifest : null;
    S.beh = new Behavior(info.expressions);
    S.loco = new Locomotion(m, S.man);
    if (S.poseEv) S.loco.setPose(S.poseEv);
    S.beh.setState(S.charState);
    computeFit();
    S.ready = true;
    console.log('[character] 외형 로드', info.appearance.id, '모션', files.motions.length, '물리', !!files.physics, '포즈', !!files.pose);
  } catch (err) {
    console.error('[character] 외형 로드 실패', err);
    api.emit('renderer.error', { message: `외형 로드 실패: ${err.message}` });
    ui.setNoAppearance(err.message);
    S.man = null;
  }
  sendCapabilities(true);
}

// 등록 때 Core를 못 찾아 측정값·rig가 빠진 외형이면 여기서 직접 잰다
function completeManifest(man, m) {
  if (man.measured && man.rig !== undefined && man.tuning) return man;
  const out = { ...man };
  const ids = [...m.drawableIndex.keys()];
  const preset = RIG.findPreset(ids);
  if (!out.rig && preset) { out.rig = preset.rig; out.hitRegions = preset.hitRegions; }
  if (!out.measured) {
    const verts = new Map(ids.map((id) => [id, m.vertices(m.drawableIndex.get(id))]));
    out.measured = RIG.measureRig(verts, out.rig);
    out.anchors = MF.anchorsFromMeasure(out.measured);
  }
  if (!out.tuning) out.tuning = MF.defaultTuning();
  console.log('[character] 측정값 없는 외형 → 로드 때 측정', preset ? preset.name : '(rig 없음)');
  return out;
}

// ───── 기준점·기능 알림 ─────
function anchorsDip() {
  if (!S.man || !S.man.anchors) {
    return { feet: { x: S.W * 0.5, y: S.H * 0.97 }, seat: { x: S.W * 0.5, y: S.H * 0.62 }, leanElbow: { x: S.W * 0.68, y: S.H * 0.45 }, headTop: { x: S.W * 0.5, y: S.H * 0.85 } };
  }
  const a = S.man.anchors;
  const id = { dx: 0, dy: 0, rot: 0 };
  const P = (p, body = id) => { const [x, y] = toDip(p[0], p[1], body, false); return { x: Math.round(x), y: Math.round(y) }; };
  const out = { feet: P(a.feet), seat: P(a.seat), headTop: P(a.headTop || [0, S.ext.maxY]) };
  // 바닥 앉기 발끝: 선 자세 측정으로 한 번만 계산(x는 발 기준점과 같게)
  if (!S.floorFeetU && S.loco && S.loco.lastMeasure && S.loco.pose === 'stand') S.floorFeetU = S.loco.floorFeetPoint(S.loco.lastMeasure);
  if (S.floorFeetU) out.floorFeet = { x: out.feet.x, y: P([a.feet[0], S.floorFeetU[1]]).y };
  // 기대기 팔꿈치: 로드 후 첫 측정으로 한 번만 계산(숨쉬기로 흔들려 계속 바뀌지 않게)
  if (!S.leanElbowU && S.loco && S.loco.lastMeasure && S.loco.pose === 'stand') S.leanElbowU = S.loco.leanElbowPoint(S.loco.lastMeasure);
  const elbow = S.leanElbowU || a.leanElbow;
  if (elbow) {
    const lt = (S.man.tuning && S.man.tuning.lean) || {};
    out.leanElbow = P(elbow, { dx: 0, dy: 0, rot: -(lt.tilt || 7) });
  }
  return out;
}

function sendCapabilities(force) {
  if (!S.W) return;
  const anchors = anchorsDip();
  const loco = S.loco;
  const compat = S.info && S.info.compat;
  const msg = {
    appearance: S.info && S.info.appearance ? S.info.appearance.id : null,
    anchors, size: { width: S.W, height: S.H },
    canWalk: !!(loco && loco.canWalk), canSit: !!(loco && loco.canSit), canLean: !!(loco && loco.canLean),
    supportedTags: supportedTags(), disabled: (compat && compat.disabled) || [], level: compat ? compat.level : 'none',
  };
  const key = JSON.stringify(msg);
  if (key === S.capsSent && !force) return;
  S.capsSent = key;
  api.emit('parts.capabilities', msg);
  placeUi();
}

function supportedTags() {
  const tags = new Set(['nod', 'tilt', 'shake', 'wink']);
  const ms = S.motionSet;
  if (ms) for (const m of ms.motions) for (const t of m.tags || []) tags.add(t);
  const disabled = new Set(((S.info && S.info.compat && S.info.compat.disabled) || []).map((d) => d.id));
  if (ms) for (const m of ms.motions) if (disabled.has(m.id)) for (const t of m.tags || []) tags.delete(t);
  if (!(S.loco && S.loco.canWalk)) { tags.delete('walk'); tags.delete('sit'); }
  if (!(S.loco && S.loco.canLean)) tags.delete('lean');
  return [...tags].sort();
}

function placeUi() {
  const a = anchorsDip();
  ui.place({ headX: a.headTop.x, headY: a.headTop.y, feetX: a.feet.x, feetY: a.feet.y, sideX: a.feet.x + 58 });
}

// ───── 모션 태그 ─────
function motionsForTag(tag) {
  const ms = S.motionSet;
  if (!ms) return [];
  const ids = (ms.stateMap && ms.stateMap[tag]) || ms.motions.filter((m) => (m.tags || []).includes(tag)).map((m) => m.id);
  return ids.filter((id) => S.model && S.model.motions.has(id));
}

// 사용자가 개별 모션을 배정한 태그인가(그러면 절차적 손짓보다 개별 모션을 먼저)
function userTag(tag) { return !!(S.motionSet && S.motionSet.userTags && S.motionSet.userTags.includes(tag)); }

function playTag(tag, priority = 2) {
  if (!S.ready) return false;
  if (userTag(tag)) {
    const ids = motionsForTag(tag);
    if (ids.length && S.model.startMotion(ids[0], Math.max(priority, 2))) return true;
  }
  if (tag === 'nod' || tag === 'tilt' || tag === 'shake') {
    const ids = motionsForTag(tag);
    if (ids.length && S.model.startMotion(ids[0], priority)) return true;
    S.beh.addShot(tag === 'shake' ? 'shake' : tag, tag === 'nod' ? 1.0 : 1.4);
    return true;
  }
  if (tag === 'wink') { S.beh.setExpression('wink', 1, 0.45); return true; }
  // 손짓은 팔 정점 변형(한 팔만 움직일 수 있음)을 먼저, 안 되면 motion3(팔B)
  // (생각하기는 팔A가 몸 뒤에 그려져 접으면 가려지므로 팔B motion3를 쓴다)
  if ((tag === 'wave' || tag === 'greet' || tag === 'point') && S.loco && S.loco.gesture(tag === 'greet' ? 'wave' : tag)) return true;
  const ids = motionsForTag(tag);
  if (!ids.length) return false;
  const id = ids[Math.floor(Math.random() * ids.length)];
  return S.model.startMotion(id, priority);
}

// ───── 클릭·끌기·hover ─────
const DRAG_PX = 5;
let down = null;

function regionAt(x, y) {
  if (!S.ready || !S.man) return null;
  const [mx, my] = toModel(x, y);
  const core = S.model.core;
  return H.hitRegion(S.man.hitRegions, (id) => {
    const i = S.model.drawableIndex.get(id);
    if (i === undefined) return null;
    const visible = id === 'HitArea' || core.drawables.opacities[i] > 0.05;
    return { v: core.drawables.vertexPositions[i], idx: core.drawables.indices[i], visible };
  }, mx, my);
}

function react(region) {
  const b = S.beh;
  if (!b) return;
  S.clicks = (S.clicks || 0) + 1;
  if (region === 'head') {
    playTag('react.click.head', 3);
    b.setExpression(S.clicks % 2 ? 'shy' : 'joy', 0.9, 2.6);
  } else if (region === 'body') {
    playTag('react.click.body', 3);
    b.setExpression('surprise', 1, 1.6);
    b.addShot('flinch', 0.5);
  } else if (region === 'legs') {
    playTag('react.click.legs', 3);
    b.setExpression(S.clicks % 2 ? 'angry' : 'worry', 0.8, 2.4);
  }
  api.emit('char.clicked', { region });
}

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  down = { x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY, t: performance.now() };
});
window.addEventListener('mousemove', (e) => {
  S.mouse.x = e.clientX; S.mouse.y = e.clientY; S.mouse.moved = true; S.mouse.inside = true;
  if (down && !S.localDrag && Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_PX) {
    S.localDrag = true;
    api.emit('char.dragged', { phase: 'start', screenX: e.screenX, screenY: e.screenY });
    startDragReaction();
  } else if (S.localDrag) {
    api.emit('char.dragged', { phase: 'move', screenX: e.screenX, screenY: e.screenY });
  }
});
window.addEventListener('mouseup', (e) => {
  if (e.button !== 0) return;
  if (S.localDrag) {
    S.localDrag = false;
    api.emit('char.dragged', { phase: 'end', screenX: e.screenX, screenY: e.screenY });
    endDragReaction();
  } else if (down && e.target === canvas) {
    const r = regionAt(e.clientX, e.clientY);
    if (r) react(r);
  }
  down = null;
});
canvas.addEventListener('dblclick', () => api.emit('ui.command', { name: 'openChat' }));
window.addEventListener('contextmenu', (e) => { e.preventDefault(); api.emit('ui.command', { name: 'contextMenu', x: e.screenX, y: e.screenY }); });
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  api.emit('ui.command', { name: 'scale', delta: e.deltaY < 0 ? 0.1 : -0.1 });
}, { passive: false });
document.addEventListener('mouseleave', () => { S.mouse.inside = false; S.mouse.moved = true; });

function startDragReaction() {
  if (!S.beh) return;
  S.beh.setExpression('surprise', 1, 999);
  if (S.loco && S.loco.pose !== 'drag') S.loco.setPose({ pose: 'drag' });
}
function endDragReaction() {
  if (!S.beh) return;
  S.beh.setExpression('shy', 0.7, 1.8);
  S.beh.addShot('settle', 1.0);
  if (S.loco && S.loco.pose === 'drag') S.loco.setPose({ pose: 'stand' });
}

function setHover(v) {
  if (v === S.hover) return;
  S.hover = v;
  api.emit('char.hover', { over: v });
}

// 그린 직후 커서 위치 화소의 알파를 읽는다(같은 프레임이라 preserveDrawingBuffer 불필요)
const px = new Uint8Array(4);
function hoverTest() {
  const m = S.mouse;
  if (!m.inside || m.x < 0 || m.y < 0 || m.x >= S.W || m.y >= S.H) { setHover(S.localDrag); return; }
  if (ui.isOver(m.x, m.y)) { setHover(true); return; }
  if (!S.ready) { setHover(false); return; }
  const x = Math.floor(m.x * S.dpr), y = canvas.height - 1 - Math.floor(m.y * S.dpr);
  gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  S.lastAlpha = px[3];
  setHover(px[3] > 24 || S.localDrag);
}

// ───── 커서 위치(시선) — 메인에서 30Hz로 받는다 ─────
let polling = false;
async function pollCursor() {
  if (polling || document.hidden) return;
  polling = true;
  try {
    const c = await api.rpc('cursor.pos');
    if (c && c.rel) {
      S.cursor = c;
      const inside = c.rel.x >= 0 && c.rel.y >= 0 && c.rel.x < S.W && c.rel.y < S.H;
      if (!inside && S.mouse.inside) { S.mouse.inside = false; S.mouse.moved = true; }
      if (inside && !S.mouse.inside) { S.mouse.x = c.rel.x; S.mouse.y = c.rel.y; S.mouse.inside = true; S.mouse.moved = true; }
      // 창이 걸어서 움직이면 커서는 그대로여도 창 기준 위치가 바뀐다 → 그 화소로 다시 판정(투명 부분은 클릭 통과 유지)
      else if (inside && !S.localDrag && (Math.abs(c.rel.x - S.mouse.x) >= 1 || Math.abs(c.rel.y - S.mouse.y) >= 1)) {
        S.mouse.x = c.rel.x; S.mouse.y = c.rel.y; S.mouse.moved = true;
      }
      const now = performance.now();
      if (c.win && S.lastWin) {
        const dt = Math.max(0.016, (now - S.lastWin.t) / 1000);
        const vx = (c.win.x - S.lastWin.x) / dt, vy = (c.win.y - S.lastWin.y) / dt;
        S.winV.x = S.winV.x * 0.6 + vx * 0.4; S.winV.y = S.winV.y * 0.6 + vy * 0.4;
      }
      if (c.win) S.lastWin = { x: c.win.x, y: c.win.y, t: now };
    }
  } catch { /* 메인 rpc 없음 */ }
  polling = false;
}
setInterval(pollCursor, 33);

function updateGaze() {
  if (!S.beh || !S.cursor || !S.cursor.rel || !S.man) return;
  const a = S.man.anchors || {};
  const head = a.headCenter || [0, 0.46];
  const [hx, hy] = toDip(head[0], head[1]);
  let dx = S.cursor.rel.x - hx, dy = hy - S.cursor.rel.y;
  if (S.flip) dx = -dx;
  const nx = dx / (S.W * 0.9 + Math.abs(dx) * 0.3);
  const ny = dy / (S.H * 0.6 + Math.abs(dy) * 0.3);
  S.beh.setGazeTarget(nx * 1.6, ny * 1.6);
}

// ───── 프레임 ─────
let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  if (document.hidden) { last = now; return; }
  const elapsed = now - last;
  if (elapsed < 15) return; // 최대 약 60fps
  const dt = Math.min(0.05, elapsed / 1000);
  last = now;
  const c0 = performance.now();

  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  if (S.ready) {
    const m = S.model;
    updateGaze();
    if (S.loco) S.loco.setDragVelocity(S.winV.x, S.winV.y);
    const pose = S.loco.update(dt, S.ppu);
    m.setPartSwitch('PartArmA', 1);
    m.setPartSwitch('PartArmB', 0);
    m.beginFrame(dt);
    S.beh.update(dt, m, { walking: S.loco.pose === 'walk' && S.loco.walk.amp > 0.3 });
    S.loco.applyParams(pose);
    m.updateModel(dt);
    S.loco.deform(pose);
    S.body = { dx: pose.body.dx || 0, dy: (pose.body.dy || 0) + 0.03 * (S.beh.hop || 0), rot: pose.body.rot || 0 };
    S.flip = S.loco.flip;
    S.aff = affine();
    m.draw(S.aff, canvas.width, canvas.height);
  }
  if (S.mouse.moved || ++S.alphaEvery % 6 === 0) { S.mouse.moved = false; hoverTest(); }

  const f = S.fps;
  f.n++; f.cpuMs += performance.now() - c0;
  if (now - f.t0 > 2000) {
    f.value = (f.n * 1000) / (now - f.t0); f.avgCpu = f.cpuMs / f.n; f.n = 0; f.cpuMs = 0; f.t0 = now;
    if (S.loco && S.loco.lastMeasure) sendCapabilities(false);
  }
}

// ───── 버스 이벤트 ─────
api.on((ev) => {
  switch (ev.type) {
    case 'parts.load': load(ev); break;
    case 'char.state':
      S.charState = ev.state;
      if (S.beh) S.beh.setState(ev.state);
      ui.setThinking(ev.state === 'thinking' || ev.state === 'working');
      ui.setSpeaking(ev.state === 'speaking');
      if (ev.state === 'thinking' && Math.random() < 0.6) playTag('think', 2);
      if (userTag(ev.state)) playTag(ev.state, 2); // 상태(listening·speaking 등)에 배정한 개별 모션
      break;
    case 'char.expression': if (S.beh) S.beh.setExpression(ev.name || 'neutral', ev.intensity == null ? 1 : ev.intensity, ev.durationMs ? ev.durationMs / 1000 : 12); break;
    case 'char.motion': playTag(ev.tag, ev.priority || 2); break;
    case 'char.pose':
      S.poseEv = ev;
      S.poseState = ev.pose;
      if (S.loco) S.loco.setPose(ev);
      // 걷기·앉기 등 절차적 자세: 완전 호환 개별 모션을 배정했으면 다리 변형은 그대로 두고 함께 재생
      if (ev.pose !== 'transition' && userTag(ev.pose)) playTag(ev.pose, 2);
      break;
    case 'char.lookAt':
      if (S.beh && Number.isFinite(ev.x) && Number.isFinite(ev.y) && S.cursor && S.cursor.win) {
        S.cursor = { ...S.cursor, rel: { x: ev.x - S.cursor.win.x, y: ev.y - S.cursor.win.y } };
      }
      break;
    case 'reply.text': ui.replyText(ev); if (ev.emotion && S.beh) S.beh.setExpression(ev.emotion, 0.8, 8); if (ev.gesture) playTag(ev.gesture); break;
    case 'reply.end': ui.replyEnd(); break;
    case 'app.notice': ui.notice(ev.message); break;
    case 'command.result': if (ev.message) ui.notice(ev.message); break;
    case 'settings.changed': ui.onSetting(ev.key, ev.value); break;
    default: break;
  }
});

// 음성 팀(audio/voice-client.js)이 보내는 입 모양·재생 상태
window.addEventListener('lipsync', (e) => { if (S.beh && e.detail) S.beh.setLip(Number(e.detail.value) || 0); });
window.addEventListener('tts-state', (e) => { ui.setSpeaking(!!(e.detail && e.detail.playing)); });

window.addEventListener('resize', resize);
matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', resize);
document.addEventListener('visibilitychange', () => { if (!document.hidden) last = performance.now(); });

// 개발·검증용(실제 마우스 없이 판정 시험)
window.__l2dDebug = {
  alphaAt(x, y) { S.mouse.x = x; S.mouse.y = y; S.mouse.inside = true; S.mouse.moved = true; return new Promise((r) => setTimeout(() => r({ alpha: S.lastAlpha, hover: S.hover }), 80)); },
  regionAt, react, playTag, anchors: anchorsDip, toModel,
  fps: () => ({ fps: S.fps.value, cpuMsPerFrame: S.fps.avgCpu }),
  drag(phase) { if (phase === 'start') startDragReaction(); else endDragReaction(); },
};

resize();
requestAnimationFrame(frame);
api.rpc('parts.loadInfo').then((info) => { if (!S.info) load(info); }).catch(() => {});
api.emit('renderer.ready', { role: 'character' });
