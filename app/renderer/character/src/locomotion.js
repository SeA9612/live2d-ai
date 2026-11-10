// 자세 상태 기계(서기·걷기·앉기·기대기·끌림·깡충) + 다리/팔 정점 변형.
// main이 보낸 char.pose를 받아 관절 각도를 만들고, model.update() 뒤에 정점을 고친다.
import G from './gait.js';
import C from './chain.js';
import RIG from '../../../main/parts/rig.js';

const { approach, clamp } = G;

// 손짓 정의: R = 캐릭터 오른팔(화면 왼쪽). 음수 각도 = 바깥쪽(화면 왼쪽)으로 들기
const GESTURES = {
  wave: { dur: 2.8 },
  point: { dur: 2.2 },
  think: { dur: 3.4 },
};
function gestureArms(kind, t) {
  if (kind === 'wave') return { R: { shoulder: -48, elbow: -92 + 22 * Math.sin(t * 2 * Math.PI * 2.1), wrist: 8 * Math.sin(t * 2 * Math.PI * 2.1 + 0.6) } };
  if (kind === 'point') return { R: { shoulder: -78, elbow: -8, wrist: -10 } };
  // 생각: 오른손을 턱 쪽으로(팔꿈치를 접어 올림)
  if (kind === 'think') return { R: { shoulder: 18, elbow: 140, wrist: 20 }, L: { shoulder: -8, elbow: -40, wrist: 0 } };
  return {};
}
function gestureParams(kind, env) {
  if (kind === 'wave') return { ParamAngleZ: 6 * env, ParamEyeLSmile: 0.7 * env, ParamEyeRSmile: 0.7 * env };
  if (kind === 'point') return { ParamAngleX: -12 * env, ParamEyeBallX: -0.8 * env, ParamBodyAngleX: -4 * env };
  if (kind === 'think') return { ParamAngleZ: -8 * env, ParamAngleY: 4 * env, ParamEyeBallY: 0.6 * env };
  return {};
}

export class Locomotion {
  constructor(model, manifest) {
    this.m = model;
    this.man = manifest;
    this.tune = (manifest && manifest.tuning) || {};
    this.rigDef = manifest && manifest.rig;
    this.pose = 'stand';
    this.target = 'stand';
    this.dir = 1;
    this.speed = 0;
    this.walk = { phase: 0, amp: 0 };
    this.stopping = false;
    this.blendFrom = null; // 이전 자세 스냅샷
    this.blendT = 1;
    this.blendDur = 0.4;
    this.last = G.standPose();
    this.time = 0;
    this.flip = false;
    this.flipW = 0; // 0~1 (좌우 반전 정도: 0.5 지점에서 바꿔 그림)
    this.hop = null;
    this.dragV = { x: 0, y: 0 };
    this.settle = 0;
    this.meshes = this.resolveMeshes();
    this.base = null; // 기본 자세 관절(로드 직후 측정)
  }

  resolveMeshes() {
    const r = this.rigDef;
    const idx = (id) => this.m.drawableIndex.get(id);
    const out = { legs: {}, arms: {} };
    if (!r) return out;
    for (const s of ['R', 'L']) {
      const l = r.legs && r.legs[s];
      if (l && [l.thigh, l.shin, l.foot].every((id) => idx(id) !== undefined)) out.legs[s] = [idx(l.thigh), idx(l.shin), idx(l.foot)];
      const a = r.arms && r.arms[s];
      if (a && [a.upper, a.fore].every((id) => idx(id) !== undefined)) out.arms[s] = [idx(a.upper), idx(a.fore), (a.hand || []).map(idx).filter((i) => i !== undefined)];
    }
    return out;
  }

  get canWalk() { return !!(this.meshes.legs.R && this.meshes.legs.L); }
  get canSit() { return this.canWalk; }
  get canLean() { return !!(this.meshes.arms.L); }

  // 현재 정점에서 관절을 잰다(몸 파라미터로 다리 뿌리가 조금 움직이므로 매 프레임)
  measure() {
    const v = (i) => this.m.vertices(i);
    const out = { legs: {}, arms: {} };
    for (const [s, [a, b, c]] of Object.entries(this.meshes.legs)) out.legs[s] = RIG.measureLeg(v(a), v(b), v(c));
    for (const [s, [a, b]] of Object.entries(this.meshes.arms)) out.arms[s] = RIG.measureArm(v(a), v(b));
    return out;
  }

  // char.pose 처리
  setPose(ev) {
    const p = ev.pose;
    if (p === 'walk') {
      this.dir = ev.direction === 'left' ? -1 : 1;
      this.speed = Number.isFinite(ev.speed) ? ev.speed : 120;
      this.stopping = false;
      if (this.pose !== 'walk') this.go('walk', 0.2);
      return;
    }
    if (p === 'transition') {
      this.hop = { t: 0, dur: (ev.durationMs || 450) / 1000, to: ev.to };
      if (ev.to === 'lean' || ev.to === 'sit') this.pendingFlip = !!ev.flip;
      // 앉은 자리에서 일어나 걷기 전: 깡충 동안 선 자세로 먼저 펴 둔다(다리를 접은 채 걷지 않게)
      if ((ev.from === 'sitFloor' || ev.from === 'sit') && ev.to !== 'sit' && ev.to !== 'sitFloor') this.go('stand', (ev.durationMs || 450) / 1000);
      // 바닥에 앉을 때: 내려앉는 동안 다리를 접는다
      if (ev.to === 'sitFloor') this.go('sitFloor', (ev.durationMs || 450) / 1000);
      return;
    }
    if (p === 'lean') this.flipTarget = !!ev.flip;
    else this.flipTarget = false;
    if (p === 'drag') { this.go('drag', 0.15); return; }
    if (this.pose === 'drag' && p === 'stand') this.settle = 0.9;
    if (this.pose === 'walk' && p !== 'walk') {
      // 걷기 끝: 발을 모은 뒤 바꾼다
      this.stopping = true;
      this.after = p;
      return;
    }
    this.go(['sit', 'sitFloor', 'lean', 'stand'].includes(p) ? p : 'stand', p === 'stand' ? 0.35 : 0.45);
  }

  go(p, dur) {
    if (p === this.pose && this.blendT >= 1) return;
    this.blendFrom = this.last;
    this.blendT = 0;
    this.blendDur = dur;
    this.pose = p;
    if (p !== 'walk') this.walk.amp = 0;
  }

  // 팔 정점 변형으로 하는 손짓(팔A 그대로, 한쪽 팔만). 반환: 시작했는지
  gesture(kind) {
    if (!this.meshes.arms.R || !GESTURES[kind]) return false;
    if (this.pose === 'lean' || this.pose === 'drag') return false;
    this.gest = { kind, t: 0, dur: GESTURES[kind].dur };
    return true;
  }

  setDragVelocity(vx, vy) { this.dragV.x = vx; this.dragV.y = vy; }

  // 지금 자세의 관절 목표
  poseNow(dt, dipPerUnit) {
    const t = this.time;
    switch (this.pose) {
      case 'walk': {
        const legs = this.lastMeasure ? this.lastMeasure.legs : null;
        const r = G.walkPose(this.walk, dt, { speedDip: this.speed, dipPerUnit, dir: this.dir, legs, tune: this.tune.walk, stopping: this.stopping });
        this.walk = r.state;
        this.wp = r.wp;
        if (this.stopping && r.state.amp < 0.03) {
          this.stopping = false;
          const next = this.after || 'stand';
          this.after = null;
          this.go(next, 0.3);
        }
        return r.pose;
      }
      case 'sit': return G.sitPose(t, this.tune.sit);
      case 'sitFloor': return G.floorSitPose(t, this.tune.floor);
      case 'lean': return G.leanPose(t, this.tune.lean);
      case 'drag': return G.dragPose(t, this.dragV.x, this.dragV.y, this.tune.drag);
      default: return G.standPose();
    }
  }

  // 프레임: 관절 자세 계산(파라미터 보정 포함). model.update() 전에 부른다
  update(dt, dipPerUnit) {
    this.time += dt;
    let p = this.poseNow(dt, dipPerUnit);
    if (this.blendT < 1) {
      this.blendT = Math.min(1, this.blendT + dt / this.blendDur);
      p = G.blendPose(this.blendFrom, p, this.blendT);
    }
    if (this.hop) {
      this.hop.t += dt;
      const u = this.hop.t / this.hop.dur;
      if (u >= 1.15) this.hop = null;
      else p = G.blendPose(p, G.hopPose(u), Math.sin(Math.PI * clamp(u, 0, 1)));
    }
    if (this.gest) {
      const g = this.gest;
      g.t += dt;
      const u = g.t / g.dur;
      if (u >= 1) this.gest = null;
      else {
        const env = Math.min(G.smooth(g.t / 0.35), G.smooth((g.dur - g.t) / 0.45));
        const target = gestureArms(g.kind, g.t);
        p.arms = { ...p.arms };
        for (const s of Object.keys(target)) p.arms[s] = G.blendPose({ a: p.arms[s] }, { a: target[s] }, env).a;
        p.params = { ...p.params, ...gestureParams(g.kind, env) };
      }
    }
    if (this.settle > 0) {
      this.settle = Math.max(0, this.settle - dt);
      const k = this.settle / 0.9;
      p.params = { ...p.params, ParamBodyAngleZ: (p.params.ParamBodyAngleZ || 0) + 6 * Math.sin(this.settle * 14) * k };
    }
    // 좌우 반전: 기대기 창이 왼쪽일 때 등. 반쯤 지났을 때 바꿔 그림
    const want = this.pose === 'lean' ? !!this.flipTarget : false;
    this.flipW = approach(this.flipW, want ? 1 : 0, 10, dt);
    this.flip = this.flipW > 0.5;
    this.last = p;
    return p;
  }

  applyParams(p) {
    for (const [id, v] of Object.entries(p.params || {})) {
      if (id === 'ParamLeg' || id === 'ParamSkirt2') this.m.set(id, v);
      else this.m.add(id, v);
    }
  }

  // model.update() 뒤: 정점 변형
  deform(p) {
    const meas = this.measure();
    this.lastMeasure = meas;
    const v = (i) => this.m.vertices(i);
    const legR = 0.035, armR = 0.03;
    for (const s of ['R', 'L']) {
      const mi = this.meshes.legs[s], j = meas.legs[s], q = p.legs[s];
      if (mi && j && q) {
        C.applyChain([[v(mi[0])], [v(mi[1])], [v(mi[2])]], [j.hip, j.knee, j.ankle],
          [q.hip, q.knee, q.ankle], [q.thighScale, q.shinScale, 1], legR);
      }
      const ma = this.meshes.arms[s], a = meas.arms[s], r = p.arms[s];
      if (ma && a && r) {
        C.applyChain([[v(ma[0])], [v(ma[1])], ma[2].map(v)], [a.shoulder, a.elbow, a.wrist],
          [r.shoulder, r.elbow, r.wrist || 0], [1, 1, 1], armR);
      }
    }
    return meas;
  }

  // 바닥 앉기 자세에서 가장 낮은 발바닥 위치(모델 단위). 창을 이 점이 바닥선에 닿게 내린다
  floorFeetPoint(meas) {
    const fp = G.floorSitPose(0, this.tune.floor);
    let best = null;
    for (const s of ['R', 'L']) {
      const j = meas && meas.legs && meas.legs[s];
      const q = fp.legs[s];
      if (!j || !j.sole) continue;
      const pt = C.transformPoint(j.sole, 2, [j.hip, j.knee, j.ankle], [q.hip, q.knee, q.ankle], [q.thighScale, q.shinScale, 1]);
      if (!best || pt[1] < best[1]) best = pt;
    }
    return best ? [0, best[1]] : null;
  }

  // 기대기 자세에서의 팔꿈치 위치(모델 단위, 몸 기울기 전)
  leanElbowPoint(meas) {
    const a = meas && meas.arms && meas.arms.L;
    if (!a) return null;
    const lp = G.leanPose(0, this.tune.lean);
    const r = lp.arms.L;
    return C.transformPoint(a.elbow, 1, [a.shoulder, a.elbow, a.wrist], [r.shoulder, r.elbow, r.wrist], [1, 1, 1]);
  }
}
