// 절차적 표정·상태 계층: 호흡·깜빡임·시선·고개·상태별 동작·표정 섞기·입 모양.
// 매 프레임 모델 파라미터에 값을 더하거나 덮어쓴다(모션 적용 뒤, 물리 전).
import G from './gait.js';

const { clamp, approach, lerp } = G;
const rnd = (a, b) => a + Math.random() * (b - a);
const STATES = ['idle', 'listening', 'thinking', 'speaking', 'working', 'done', 'error'];

export class Behavior {
  constructor(expressions) {
    this.t = 0;
    this.exprDefs = new Map(((expressions && expressions.expressions) || []).map((e) => [e.name, e]));
    this.expr = { name: 'neutral', intensity: 0, w: 0, until: 0 };
    this.prevExpr = null;
    this.state = 'idle';
    this.stateSince = 0;
    this.stateW = Object.fromEntries(STATES.map((s) => [s, s === 'idle' ? 1 : 0]));
    this.blink = { next: rnd(1.5, 4), phase: -1, double: false };
    this.wink = 0;
    this.gaze = { x: 0, y: 0, tx: 0, ty: 0, lastMove: 0, idleTarget: [0, 0], idleNext: 0 };
    this.mouth = { v: 0, target: 0, playing: false, lastEvent: -10 };
    this.oneShots = []; // { kind, start, dur }
    this.lookAt = null;
  }

  setState(s) {
    if (!STATES.includes(s) || s === this.state) return;
    this.state = s;
    this.stateSince = this.t;
    if (s === 'error') this.addShot('shake', 1.0);
    if (s === 'done') this.addShot('hop', 0.7);
  }

  setExpression(name, intensity = 1, holdSec = 12) {
    if (!this.exprDefs.has(name)) name = name === 'neutral' ? 'neutral' : (this.exprDefs.has('neutral') ? 'neutral' : name);
    if (this.expr.name === name) {
      this.expr.intensity = clamp(intensity, 0, 1);
      this.expr.until = this.t + holdSec;
      return;
    }
    if (this.expr.w > 0.01) this.prevExpr = { ...this.expr };
    this.expr = { name, intensity: clamp(intensity, 0, 1), w: 0, until: this.t + holdSec };
  }

  addShot(kind, dur) { this.oneShots.push({ kind, start: this.t, dur }); }

  // 커서(창 기준 정규화 -1~1, 위 +)
  setGazeTarget(x, y) {
    const nx = clamp(x, -1, 1), ny = clamp(y, -1, 1);
    if (Math.abs(nx - this.gaze.tx) > 0.01 || Math.abs(ny - this.gaze.ty) > 0.01) this.gaze.lastMove = this.t;
    this.gaze.tx = nx; this.gaze.ty = ny;
  }

  setLip(v) { this.mouth.target = clamp(v, 0, 1); this.mouth.lastEvent = this.t; }

  update(dt, m, opts = {}) {
    this.t += dt;
    const t = this.t;
    // 상태 가중치
    for (const s of STATES) this.stateW[s] = approach(this.stateW[s], s === this.state ? 1 : 0, 4, dt);
    const W = this.stateW;

    // 호흡·몸 살랑임
    m.set('ParamBreath', 0.5 + 0.5 * Math.sin(t * 2 * Math.PI / 3.4));
    const calm = 1 - 0.6 * (W.working + W.thinking);
    m.add('ParamBodyAngleX', 1.6 * Math.sin(t * 0.41) * calm);
    m.add('ParamBodyAngleZ', 1.3 * Math.sin(t * 0.29 + 1.1) * calm);
    m.add('ParamAngleZ', 1.6 * Math.sin(t * 0.53 + 0.4) * calm);
    m.add('ParamBodyAngleY', 0.8 * Math.sin(t * 2 * Math.PI / 3.4 + 0.6));

    // 시선: 커서가 오래 멈추면 가끔 둘러본다
    const g = this.gaze;
    let tx = g.tx, ty = g.ty;
    if (opts.walking) { tx = 0; ty = 0; }
    else if (t - g.lastMove > 6 && W.listening < 0.5) {
      if (t > g.idleNext) { g.idleTarget = [rnd(-0.7, 0.7), rnd(-0.3, 0.4)]; g.idleNext = t + rnd(2, 4.5); }
      tx = lerp(tx, g.idleTarget[0], 0.8); ty = lerp(ty, g.idleTarget[1], 0.8);
    }
    // 상태별 시선 보정
    tx = lerp(tx, 0.5, W.thinking * 0.8); ty = lerp(ty, 0.75, W.thinking * 0.8);
    ty = lerp(ty, -0.65, W.working * 0.85);
    g.x = approach(g.x, tx, 7, dt);
    g.y = approach(g.y, ty, 7, dt);
    m.add('ParamEyeBallX', g.x);
    m.add('ParamEyeBallY', g.y);
    m.add('ParamAngleX', g.x * 20);
    m.add('ParamAngleY', g.y * 14);
    m.add('ParamBodyAngleX', g.x * 4);
    m.add('ParamAngleZ', -g.x * g.y * 5);

    // 상태별 동작
    if (W.listening > 0.01) {
      const w = W.listening;
      m.add('ParamAngleZ', 7 * w);
      m.add('ParamBodyAngleY', 3 * w);
      m.add('ParamBrowLY', 0.35 * w); m.add('ParamBrowRY', 0.35 * w);
      const nod = Math.max(0, Math.sin((t - this.stateSince) * 2 * Math.PI / 2.6)) ** 6;
      m.add('ParamAngleY', -6 * nod * w);
    }
    if (W.thinking > 0.01) {
      const w = W.thinking;
      m.add('ParamAngleZ', -8 * w + 2 * Math.sin(t * 1.3) * w);
      m.add('ParamAngleX', 7 * w);
      m.add('ParamBrowLForm', -0.4 * w); m.add('ParamBrowRForm', -0.4 * w);
      m.add('ParamBrowLY', 0.2 * w);
      m.set('ParamMouthForm', lerp(m.get('ParamMouthForm'), -0.3, w));
      m.add('ParamShoulder', 0.2 * w);
    }
    if (W.speaking > 0.01) {
      const w = W.speaking;
      const a = this.mouth.v;
      m.add('ParamAngleY', (2.5 * Math.sin(t * 5.1) * a + 1.5 * Math.sin(t * 1.7)) * w);
      m.add('ParamAngleX', 2 * Math.sin(t * 1.1) * w);
      m.add('ParamBrowLY', 0.3 * a * w); m.add('ParamBrowRY', 0.3 * a * w);
      m.add('ParamArmRA', 2.5 * Math.sin(t * 1.6) * w);
      m.add('ParamArmLA', 2 * Math.sin(t * 1.3 + 1) * w);
    }
    if (W.working > 0.01) {
      const w = W.working;
      m.add('ParamAngleY', -10 * w);
      m.add('ParamBodyAngleY', -3 * w);
      // 글 읽듯 눈이 좌우로 훑는다
      const sweep = ((t * 0.9) % 1);
      m.add('ParamEyeBallX', (sweep < 0.85 ? lerp(-0.5, 0.5, sweep / 0.85) : lerp(0.5, -0.5, (sweep - 0.85) / 0.15)) * w);
      m.add('ParamHandL', 0.5 * Math.sin(t * 13) * w); m.add('ParamHandR', 0.5 * Math.sin(t * 11 + 1) * w);
      m.add('ParamBrowLForm', -0.3 * w); m.add('ParamBrowRForm', -0.3 * w);
    }
    if (W.done > 0.01) {
      const w = W.done;
      m.set('ParamEyeLSmile', lerp(m.get('ParamEyeLSmile'), 1, w));
      m.set('ParamEyeRSmile', lerp(m.get('ParamEyeRSmile'), 1, w));
      m.set('ParamMouthForm', lerp(m.get('ParamMouthForm'), 1, w));
      m.add('ParamCheek', 0.5 * w);
      m.add('ParamAngleZ', 5 * Math.sin(t * 3) * w);
      m.add('ParamArmRA', -4 * w); m.add('ParamArmLA', -4 * w);
    }
    if (W.error > 0.01) {
      const w = W.error;
      m.add('ParamBrowLAngle', -0.7 * w); m.add('ParamBrowRAngle', -0.7 * w);
      m.add('ParamBrowLForm', -0.8 * w); m.add('ParamBrowRForm', -0.8 * w);
      m.set('ParamMouthForm', lerp(m.get('ParamMouthForm'), -1.2, w));
      m.add('ParamAngleY', -5 * w);
      m.add('ParamShoulder', 0.5 * w);
    }

    // 한 번짜리 동작(고개 젓기·깡충 등)
    let hop = 0;
    this.oneShots = this.oneShots.filter((s) => t - s.start < s.dur);
    for (const s of this.oneShots) {
      const u = (t - s.start) / s.dur;
      const env = Math.sin(Math.PI * u);
      if (s.kind === 'shake') m.add('ParamAngleX', 14 * Math.sin(u * Math.PI * 6) * (1 - u));
      else if (s.kind === 'tilt') m.add('ParamAngleZ', 12 * env);
      else if (s.kind === 'nod') m.add('ParamAngleY', -12 * Math.max(0, Math.sin(u * Math.PI * 4)) * env);
      else if (s.kind === 'hop') hop = Math.max(hop, Math.abs(Math.sin(u * Math.PI * 2)) * (1 - u));
      else if (s.kind === 'flinch') { m.add('ParamShoulder', env); m.add('ParamAngleY', -8 * env); }
      else if (s.kind === 'settle') { m.add('ParamAngleZ', 6 * Math.sin(u * Math.PI * 3) * (1 - u)); m.add('ParamBodyAngleZ', 4 * Math.sin(u * Math.PI * 3) * (1 - u)); }
    }
    this.hop = hop;

    // 표정 섞기
    this.applyExpressions(dt, m);

    // 입 모양(립싱크). 이벤트가 끊기면 닫는다
    const mo = this.mouth;
    if (t - mo.lastEvent > 0.25) mo.target = 0;
    mo.v = approach(mo.v, mo.target, mo.target > mo.v ? 30 : 14, dt);
    if (mo.v > 0.01) {
      m.set('ParamMouthOpenY', Math.max(m.get('ParamMouthOpenY'), clamp(mo.v * 1.1, 0, 1)));
      const form = m.get('ParamMouthForm');
      m.set('ParamMouthForm', lerp(form, clamp(form, -0.4, 0.6) + 0.25 * Math.sin(t * 6.3), clamp(mo.v * 2, 0, 1)));
    }

    // 깜빡임(표정의 눈 크기에 곱한다)
    let open = 1;
    const b = this.blink;
    if (b.phase < 0 && t >= b.next) { b.phase = 0; b.double = Math.random() < 0.15; }
    if (b.phase >= 0) {
      b.phase += dt;
      const close = 0.07, hold = 0.03, reopen = 0.09;
      if (b.phase < close) open = 1 - b.phase / close;
      else if (b.phase < close + hold) open = 0;
      else if (b.phase < close + hold + reopen) open = (b.phase - close - hold) / reopen;
      else {
        b.phase = -1;
        b.next = t + (b.double ? 0.12 : rnd(2.0, 5.5) * (W.thinking > 0.5 ? 0.7 : 1));
        b.double = false;
      }
    }
    m.set('ParamEyeLOpen', m.get('ParamEyeLOpen') * open);
    m.set('ParamEyeROpen', m.get('ParamEyeROpen') * open);
  }

  applyOne(m, def, w) {
    for (const p of def.params || []) {
      const cur = m.get(p.id);
      if (p.blend === 'Add') m.set(p.id, cur + p.value * w);
      else if (p.blend === 'Multiply') m.set(p.id, cur * lerp(1, p.value, w));
      else m.set(p.id, lerp(cur, p.value, w));
    }
  }

  applyExpressions(dt, m) {
    const e = this.expr;
    if (this.t > e.until && e.name !== 'neutral') { this.prevExpr = { ...e }; this.expr = { name: 'neutral', intensity: 0, w: 0, until: Infinity }; }
    const cur = this.expr;
    const def = this.exprDefs.get(cur.name);
    const fin = def && def.fadeIn ? def.fadeIn : 0.3;
    cur.w = approach(cur.w, 1, 3 / fin, dt);
    if (this.prevExpr) {
      const pd = this.exprDefs.get(this.prevExpr.name);
      const fo = pd && pd.fadeOut ? pd.fadeOut : 0.4;
      this.prevExpr.w = approach(this.prevExpr.w, 0, 3 / fo, dt);
      if (pd) this.applyOne(m, pd, this.prevExpr.w * this.prevExpr.intensity);
      if (this.prevExpr.w < 0.01) this.prevExpr = null;
    }
    if (def) this.applyOne(m, def, cur.w * cur.intensity);
  }
}
