// 설정 화면 미리보기: 캔버스 하나에 외형을 그려 둔다(기본 숨쉬기·깜빡임만).
// 사용: L2DPreview.show(canvas, loadInfo) / L2DPreview.pose(canvas, 'walk'|'sit'|'sitFloor'|'lean'|'stand')
import { startFramework, CharModel } from './live2d.js';
import { loadModelFiles } from './loader.js';
import { Behavior } from './behavior.js';
import { Locomotion } from './locomotion.js';

const views = new Map();

async function show(canvas, info) {
  let v = views.get(canvas);
  if (v && v.model) { v.model.dispose(); v.model = null; }
  if (!v) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true });
    v = { gl, canvas, model: null, raf: 0 };
    views.set(canvas, v);
  }
  if (!info || !info.appearance) return false;
  startFramework();
  const files = await loadModelFiles(info, { withMotions: false });
  const m = new CharModel();
  m.setup(v.gl, files);
  v.model = m;
  v.man = info.appearance.manifest;
  v.beh = new Behavior(info.expressions);
  v.loco = new Locomotion(m, v.man);
  if (!v.raf) loop(v);
  return true;
}

function loop(v) {
  let last = performance.now();
  const step = (now) => {
    v.raf = requestAnimationFrame(step);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const gl = v.gl, c = v.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const m = v.model;
    if (!m) return;
    const ext = (v.man.measured && v.man.measured.extent) || { minX: -0.2, maxX: 0.2, minY: -0.67, maxY: 0.6 };
    const pose = v.loco.update(dt, (h / dpr) * 0.9 / (ext.maxY - ext.minY));
    m.setPartSwitch('PartArmA', 1);
    m.setPartSwitch('PartArmB', 0);
    m.beginFrame(dt);
    v.beh.update(dt, m, {});
    v.loco.applyParams(pose);
    m.updateModel(dt);
    v.loco.deform(pose);
    // 높이의 90%에 맞춤
    const s = (1.8 / (ext.maxY - ext.minY)) * 0.95;
    const cy = (ext.maxY + ext.minY) / 2;
    const r = (pose.body.rot || 0) * Math.PI / 180;
    const sx = s * (h / w);
    m.draw([sx * Math.cos(r), s * Math.sin(r), -sx * Math.sin(r), s * Math.cos(r), 0, -cy * s], w, h);
  };
  v.raf = requestAnimationFrame(step);
}

function pose(canvas, p) {
  const v = views.get(canvas);
  if (v && v.loco) v.loco.setPose({ pose: p, direction: 'right', speed: 120 });
}

// 개별 동작·표정 미리보기(설정 화면). rpc parts.singleFile 결과를 그대로 받는다
async function playSingle(canvas, f) {
  const v = views.get(canvas);
  if (!v || !v.model || !f || !f.ok) return false;
  if (f.item.kind === 'expression') {
    if (!f.expression) return false;
    v.beh.exprDefs.set(`__preview_${f.item.id}`, { ...f.expression, name: `__preview_${f.item.id}` });
    v.beh.setExpression(`__preview_${f.item.id}`, 1, 3);
    return true;
  }
  const u8 = await window.live2dai.rpc('parts.readFile', { path: f.path });
  const buf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  const id = `__preview_${f.item.id}`;
  if (!v.model.addMotion({ id, fadeIn: 0.3, fadeOut: 0.3 }, buf)) return false;
  return v.model.startMotion(id, 3);
}

window.L2DPreview = { show, pose, playSingle };
