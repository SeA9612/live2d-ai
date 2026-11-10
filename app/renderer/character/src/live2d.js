// Live2D 그리기 계층: 공식 CubismWebFramework 5-r.5를 직접 사용한다.
// 정점 변형을 위해 model.update() 뒤, 그리기 전에 끼어들 수 있게 단계를 나눠 둔다.
import { CubismFramework, Option, LogLevel } from '@framework/live2dcubismframework';
import { CubismUserModel } from '@framework/model/cubismusermodel';
import { CubismMotion } from '@framework/motion/cubismmotion';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { CubismShaderManager_WebGL } from '@framework/rendering/cubismshader_webgl';
import shaders from 'virtual:cubism-shaders';

const SHADER_PREFIX = 'l2d-shader/';
let started = false;

// 셰이더는 번들에 들어 있다. 프레임워크가 fetch로 읽으므로 그 경로만 가로챈다.
function installShaderFetch() {
  const orig = window.fetch.bind(window);
  window.fetch = (url, init) => {
    const u = String(url);
    const i = u.indexOf(SHADER_PREFIX);
    if (i >= 0) {
      const name = u.slice(i + SHADER_PREFIX.length);
      if (shaders[name] != null) return Promise.resolve(new Response(shaders[name], { status: 200 }));
      return Promise.resolve(new Response('', { status: 404 }));
    }
    return orig(url, init);
  };
}

export function startFramework() {
  if (started) return;
  if (typeof Live2DCubismCore === 'undefined') throw new Error('Cubism Core가 없습니다');
  installShaderFetch();
  const opt = new Option();
  opt.logFunction = (m) => console.log('[cubism]', m);
  opt.loggingLevel = LogLevel.LogLevel_Warning;
  CubismFramework.startUp(opt);
  CubismFramework.initialize();
  started = true;
}

export const idOf = (s) => CubismFramework.getIdManager().getId(s);

// 렌더러용 모델. 매 프레임 파라미터를 기본값에서 다시 쌓는다(이전 프레임 값이 남지 않게).
export class CharModel extends CubismUserModel {
  constructor() {
    super();
    this.motions = new Map(); // id → { motion, def }
    this.textures = [];
    this.ready = false;
    this.paramIndex = new Map();
    this.drawableIndex = new Map();
  }

  // files: { moc: ArrayBuffer, textures: ImageBitmap[], physics?: ArrayBuffer, pose?: ArrayBuffer, motions: [{def, buffer}] }
  setup(gl, files) {
    this.loadModel(files.moc, true);
    if (!this._model) throw new Error('moc3를 불러오지 못했습니다');
    if (files.physics) this.loadPhysics(files.physics, files.physics.byteLength);
    if (files.pose) this.loadPose(files.pose, files.pose.byteLength);
    for (const m of files.motions || []) this.addMotion(m.def, m.buffer);
    const core = this._model.getModel();
    this.core = core;
    this.defaults = Float32Array.from(core.parameters.defaultValues);
    this.values = core.parameters.values;
    this.mins = core.parameters.minimumValues;
    this.maxs = core.parameters.maximumValues;
    core.parameters.ids.forEach((id, i) => this.paramIndex.set(id, i));
    core.drawables.ids.forEach((id, i) => this.drawableIndex.set(id, i));
    this.partIds = Array.from(core.parts.ids);

    this.createRenderer(gl.drawingBufferWidth, gl.drawingBufferHeight);
    const r = this.getRenderer();
    r.startUp(gl);
    r.setIsPremultipliedAlpha(true);
    files.textures.forEach((bmp, i) => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, null);
      r.bindTexture(i, tex);
      this.textures.push(tex);
      if (bmp.close) bmp.close();
    });
    r.loadShaders(SHADER_PREFIX);
    this.gl = gl;
    this.mvp = new CubismMatrix44();
    // 물리 안정화: 첫 프레임에 머리카락이 튀지 않게
    this._model.update();
    if (this._physics && this._physics.stabilization) this._physics.stabilization(this._model);
    this.ready = true;
  }

  // motion3 하나를 더한다(같은 id면 교체). 설정 화면 미리보기에서도 쓴다
  addMotion(def, buffer) {
    const motion = CubismMotion.create(buffer, buffer.byteLength);
    if (!motion) { console.warn('[live2d] 모션 해석 실패', def.id); return false; }
    motion.setFadeInTime(def.fadeIn != null ? def.fadeIn : 0.3);
    motion.setFadeOutTime(def.fadeOut != null ? def.fadeOut : 0.3);
    motion.setLoop(!!def.loop);
    motion.setEffectIds([], []);
    this.motions.set(def.id, { motion, def });
    return true;
  }

  has(id) { return this.paramIndex.has(id); }

  // 값 쓰기(범위 제한). w<1이면 현재 값과 섞는다.
  set(id, v, w = 1) {
    const i = this.paramIndex.get(id);
    if (i === undefined) return;
    const cur = this.values[i];
    let x = w >= 1 ? v : cur + (v - cur) * w;
    if (x < this.mins[i]) x = this.mins[i];
    if (x > this.maxs[i]) x = this.maxs[i];
    this.values[i] = x;
  }

  add(id, v) {
    const i = this.paramIndex.get(id);
    if (i === undefined) return;
    this.set(id, this.values[i] + v);
  }

  get(id) {
    const i = this.paramIndex.get(id);
    return i === undefined ? 0 : this.values[i];
  }

  // 프레임 1단계: 기본값으로 되돌리고 모션을 적용
  beginFrame(dt) {
    this.values.set(this.defaults);
    this._motionManager.updateMotion(this._model, dt);
  }

  // 표시 묶음(pose3) 전환용: 파츠 id 이름의 가상 파라미터
  setPartSwitch(partId, v) { this._model.setParameterValueById(idOf(partId), v); }

  // 프레임 2단계: 물리·포즈 후 Core 계산
  updateModel(dt) {
    if (this._physics) this._physics.evaluate(this._model, dt);
    if (this._pose) this._pose.updateParameters(this._model, dt);
    this._model.update();
  }

  startMotion(id, priority = 2) {
    const m = this.motions.get(id);
    if (!m) return false;
    this._motionManager.setReservePriority(priority);
    this._motionManager.startMotionPriority(m.motion, false, priority);
    return true;
  }

  stopMotions() { this._motionManager.stopAllMotions(); }
  isMotionFinished() { return this._motionManager.isFinished(); }

  vertices(drawableIdx) { return this.core.drawables.vertexPositions[drawableIdx]; }

  // 3단계: 그리기. m: [a,b,c,d,tx,ty] (모델 단위 → NDC 2D 아핀)
  draw(m, width, height) {
    const gl = this.gl;
    const t = this.mvp.getArray();
    t.fill(0);
    t[0] = m[0]; t[1] = m[1]; t[4] = m[2]; t[5] = m[3]; t[10] = 1; t[12] = m[4]; t[13] = m[5]; t[15] = 1;
    const r = this.getRenderer();
    // 셰이더를 비동기로 읽는 동안은 그리지 않는다(경고 반복 방지)
    if (!this.shaderReady) {
      const sh = CubismShaderManager_WebGL.getInstance().getShader(gl);
      if (!sh || !sh._isShaderLoaded) return;
      this.shaderReady = true;
    }
    r.setMvpMatrix(this.mvp);
    r.setRenderTargetSize(width, height);
    r.setRenderState(null, [0, 0, width, height]);
    r.drawModel(SHADER_PREFIX);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  dispose() {
    const gl = this.gl;
    for (const { motion } of this.motions.values()) { try { motion.release(); } catch { /* 무시 */ } }
    this.motions.clear();
    if (gl) for (const t of this.textures) gl.deleteTexture(t);
    this.textures = [];
    try { this.release(); } catch (err) { console.warn('[live2d] 해제 오류', err); }
    this.ready = false;
  }
}

export async function bitmapFromBytes(bytes, type = 'image/png') {
  const blob = new Blob([bytes], { type });
  return createImageBitmap(blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' });
}
