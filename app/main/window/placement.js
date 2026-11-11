'use strict';
// 캐릭터 위치 상태 기계(메인 담당). 움직임 그림은 렌더러가 char.pose를 보고 그린다.
// 자세: stand | walk | sit(창 위) | sitFloor(바닥·작업 표시줄 위) | lean (+ 짧은 transition)
// host: { getBounds, setPosition(x,y), setOpacity(v), getDisplays(), anchors(), isHidden(), isDragging() }
const geo = require('./geometry');

const FRAME_MS = 16;
const HOP_MS = 420;
const FADE_MS = 250;

class Placement {
  constructor({ host, tracker, bus, settings, speed = 120 }) {
    this.host = host;
    this.tracker = tracker;
    this.bus = bus;
    this.settings = settings;
    this.speed = speed; // DIP/초
    this.token = 0;
    this.timer = null;
    this.state = { pose: 'stand', target: null, side: null, ratio: 0.5, busy: false, task: null };
    this.roamTimer = null;

    bus.on('window.targetChanged', (ev) => this._onTargetChanged(ev));
    bus.on('settings.changed', (ev) => {
      if (ev.key === 'window.roam') (ev.value ? this._scheduleRoam() : this._clearRoam());
    });
    if (settings.get('window.roam')) this._scheduleRoam();
  }

  // ───── 공개 API (명령 팀 사용). 모두 Promise<{ok, message}> ─────

  moveTo(opts = {}) {
    return this._run('moveTo', async (tk) => {
      const displays = this.host.getDisplays();
      let d = null;
      if (opts.displayId != null) d = displays.find((x) => x.id === opts.displayId);
      else if (opts.displayIndex != null) d = displays[opts.displayIndex];
      if ((opts.displayId != null || opts.displayIndex != null) && !d) return fail('그런 화면이 없어요');
      const b = this.host.getBounds();
      const size = { width: b.width, height: b.height };
      if (typeof opts.x === 'number') {
        // x,y: 발 위치(화면 DIP). y가 없으면 바닥.
        const a = this.host.anchors();
        const pt = { x: opts.x, y: typeof opts.y === 'number' ? opts.y : b.y + a.feet.y };
        d = d || geo.displayAt(displays, pt) || geo.nearestDisplay(displays, pt);
        if (!(await this._walkWindowTo(tk, d.id, opts.x - a.feet.x))) return cancelled();
        if (typeof opts.y === 'number' && !(await this._hop(tk, opts.y - a.feet.y, 'stand', 'stand'))) return cancelled();
        if (typeof opts.y === 'number') this.settleSoon();
        return ok('이동했어요');
      }
      d = d || this._currentDisplay();
      const corner = opts.corner || 'bottom-right';
      const p = geo.cornerWindowPos(d.workArea, size, corner);
      if (!(await this._walkWindowTo(tk, d.id, p.x))) return cancelled();
      if (corner.startsWith('top') && !(await this._hop(tk, p.y, 'stand', 'stand'))) return cancelled();
      if (corner.startsWith('top')) this.settleSoon(); // 발 아래가 비어 있으면 잠시 뒤 내려온다(F6)
      return ok('이동했어요');
    });
  }

  // 창이 덜 덮인 쪽으로 비켜 서기
  stepAside() {
    return this._run('stepAside', async (tk) => {
      const d = this._currentDisplay();
      const rects = this.tracker.listWindows({ includeMinimized: false })
        .map((w) => w.rect).filter((r) => r && geo.intersectArea(r, d.workArea) > 0);
      const side = geo.emptierSide(d.workArea, rects);
      const b = this.host.getBounds();
      const p = geo.cornerWindowPos(d.workArea, b, `bottom-${side}`);
      if (!(await this._walkWindowTo(tk, d.id, p.x))) return cancelled();
      return ok(side === 'left' ? '왼쪽으로 비켰어요' : '오른쪽으로 비켰어요');
    });
  }

  // 창 위 가장자리에 앉기
  sitOn(hwnd) {
    // 이미 그 창 위에 앉아 있으면 그대로(추적을 끊지 않는다)
    if (this.state.pose === 'sit' && this.state.target === Number(hwnd) && !this.state.busy) return Promise.resolve({ ok: true, message: '이미 앉아 있어요', already: true });
    // 갈 수 없는 창이면 지금 상태(앉기·추적)를 건드리지 않고 거절한다.
    // (이전: _run이 먼저 추적을 끊어, 거절 뒤 창을 최소화해도 내려오지 않았다 — 2026-11-11 입회 검증)
    {
      const w = this.tracker.getWindow(hwnd);
      if (!w || w.minimized || !w.rect) return Promise.resolve(fail('그 창을 찾을 수 없어요'));
      if (!this._sitPos(w.rect, this.host.anchors(), this.host.getBounds(), this.host.getDisplays(), null)) return Promise.resolve(fail('그 창 위에는 앉을 자리가 없어요'));
    }
    return this._run('sitOn', async (tk) => {
      const w = this.tracker.getWindow(hwnd);
      if (!w || w.minimized || !w.rect) return fail('그 창을 찾을 수 없어요');
      // 다가가는 동안 최소화·닫힘을 바로 알 수 있게 먼저 추적한다(F3). 실패·취소 때는 아래 finally에서 푼다.
      this.state.approach = Number(hwnd);
      this.state.approachLost = null;
      this.tracker.track(hwnd);
      try {
        const res = await this._sitOnRun(tk, hwnd, w);
        // 다가가는 중 대상 창이 내려가 멈춘 것이면 '다른 동작으로 바뀜'이 아니라 그 이유를 돌려준다(2회차 R2-1)
        if (res && res.cancelled && this.state.approachLost && this.state.approachLost.hwnd === Number(hwnd)) {
          return { ok: false, lost: true, message: this.state.approachLost.reason };
        }
        return res;
      } finally {
        if (this.state.approach === Number(hwnd)) this.state.approach = null;
        if (this.state.target !== Number(hwnd)) this.tracker.untrack(hwnd);
      }
    });
  }

  async _sitOnRun(tk, hwnd, w) {
    {
      const a = this.host.anchors();
      const b = this.host.getBounds();
      const displays = this.host.getDisplays();
      const check = this._sitPos(w.rect, a, b, displays, null);
      if (!check) return fail('그 창 위에는 앉을 자리가 없어요');
      const d = geo.displayAt(displays, check.seatPt) || geo.nearestDisplay(displays, check.seatPt);
      if (!(await this._walkWindowTo(tk, d.id, check.x))) return cancelled();
      // 걷는 사이 창이 움직였을 수 있다
      const w2 = this.tracker.getWindow(hwnd);
      if (!w2 || w2.minimized || !w2.rect) { await this._dropToGround(tk); return fail('창이 사라졌어요'); }
      const pos = this._sitPos(w2.rect, a, this.host.getBounds(), displays, check.ratio);
      if (!pos) { await this._dropToGround(tk); return fail('그 창 위에는 앉을 자리가 없어요'); }
      if (!(await this._hop(tk, pos.y, 'stand', 'sit', pos.x))) return cancelled();
      // 도착했을 때 창이 그새 최소화·닫혔으면 앉지 않고 내려온다(F3)
      const w3 = this.tracker.getWindow(hwnd);
      if (!w3 || w3.minimized || !w3.rect) {
        this.state.pose = 'sit';
        await this._dropToGround(tk);
        this._setPose('stand');
        return fail('창이 내려갔어요');
      }
      this.state.target = Number(hwnd);
      this.state.ratio = pos.ratio;
      this.state.side = null;
      this.tracker.track(hwnd);
      this._setPose('sit', { target: Number(hwnd) });
      return ok('창 위에 앉았어요');
    }
  }

  // 바닥(작업 영역 아래 가장자리 = 작업 표시줄 위)에 앉기. 아래에 창이 없을 때 "앉아 있어"가 쓴다.
  // 다리는 렌더러가 앞으로 뻗은 바닥 앉기 자세(sitFloor)로 그리고, 그때의 발끝(floorFeet)이 바닥선에 닿게 창을 내린다.
  sitFloor() {
    if (this.state.pose === 'sitFloor' && !this.state.busy) return Promise.resolve({ ok: true, message: '이미 바닥에 앉아 있어요', already: true });
    return this._run('sitFloor', async (tk) => {
      const a = this.host.anchors();
      const d = this._currentDisplay();
      if (!d) return fail('앉을 화면을 찾지 못했어요');
      const x = this._clampWinX(d, this.host.getBounds().x);
      const y = geo.groundWindowY(d.workArea, floorFeetOf(a).y);
      const from = this.state.pose === 'walk' || this.state.pose === 'transition' ? 'stand' : this.state.pose;
      if (!(await this._hop(tk, y, from, 'sitFloor', x))) return cancelled();
      this._setPose('sitFloor', { surface: 'floor' });
      return ok('바닥에 앉았어요');
    });
  }

  // 앉아 있던 자리에서 일어나 바닥에 선다(바닥 앉기·창 위 앉기 모두)
  standUp() {
    return this._run('standUp', async (tk) => {
      if (this.state.pose === 'stand') return ok('이미 서 있어요');
      if (this.state.pose === 'sit' || this.state.pose === 'lean') { if (!(await this._dropToGround(tk))) return cancelled(); }
      else { const d = this._currentDisplay(); if (!(await this._ensureGrounded(tk, d))) return cancelled(); }
      this._setPose('stand'); // 이미 바닥 높이라 깡충이 없어도 자세는 바꾼다(F2)
      return ok('일어났어요');
    });
  }

  // 창 옆면에 기대기. side: 'left'(창 왼쪽에 섬) | 'right' | 생략(가까운 쪽)
  leanOn(hwnd, side) {
    return this._run('leanOn', async (tk) => {
      const w = this.tracker.getWindow(hwnd);
      if (!w || w.minimized || !w.rect) return fail('그 창을 찾을 수 없어요');
      const displays = this.host.getDisplays();
      if (!side) {
        const fx = this._feet().x;
        side = Math.abs(fx - w.rect.x) <= Math.abs(fx - geo.right(w.rect)) ? 'left' : 'right';
      }
      let pos = this._leanPos(w.rect, side, displays);
      if (!pos) {
        side = side === 'left' ? 'right' : 'left';
        pos = this._leanPos(w.rect, side, displays);
      }
      if (!pos) return fail('기댈 자리가 없어요');
      if (!(await this._walkWindowTo(tk, pos.display.id, pos.x))) return cancelled();
      this.state.target = Number(hwnd);
      this.state.side = side;
      this.tracker.track(hwnd);
      this._setPose('lean', { target: Number(hwnd), side, flip: side === 'right' });
      return ok('창에 기댔어요');
    });
  }

  goToDisplay(n) {
    const displays = this.host.getDisplays();
    const d = displays[n];
    if (!d) return Promise.resolve(fail('그런 화면이 없어요'));
    return this._run('goToDisplay', async (tk) => {
      const cur = this._currentDisplay();
      const b = this.host.getBounds();
      const frac = (b.x - cur.workArea.x) / Math.max(1, cur.workArea.width - b.width);
      const x = d.workArea.x + geo.clamp(frac, 0, 1) * Math.max(0, d.workArea.width - b.width);
      if (!(await this._walkWindowTo(tk, d.id, Math.round(x)))) return cancelled();
      return ok(`${n + 1}번 화면으로 왔어요`);
    });
  }

  startRoam() { this.settings.set('window.roam', true); return ok('돌아다닐게요'); }
  stopRoam() { this.settings.set('window.roam', false); this.stop(); return ok('그만 돌아다닐게요'); }
  hide() { this.settings.set('window.hidden', true); return ok('숨었어요'); }
  // 사용자 숨김만 푼다. 전체화면 등 다른 이유로 계속 숨어 있으면 그 이유를 함께 돌려준다(명령 답변이 솔직하도록)
  show() {
    this.settings.set('window.hidden', false);
    const still = ((this.host.hideReasons && this.host.hideReasons()) || []).filter((r) => r !== 'user');
    if (still.length) return { ok: true, message: '숨김 이유가 남아 있어요', stillHidden: still };
    return ok('다시 나왔어요');
  }
  setScale(s) {
    const v = Math.round(geo.clamp(Number(s) || 1, 0.3, 3) * 100) / 100;
    this.settings.set('window.scale', v);
    return ok(`크기를 ${Math.round(v * 100)}%로 바꿨어요`);
  }

  // 현재 동작 멈추고 그 자리에 선다(앉기/기대기는 유지하지 않음)
  // 단, 바닥에 앉아 가만히 있는 중이면 "거기 있어"(stopRoam)로 일으켜 세우지 않는다.
  // 바닥 앉기에서 그냥 서면 발이 바닥 아래로 내려가므로 바닥까지 올라서며 일어난다.
  stop(reason = 'stop') {
    const was = this.state.pose;
    if (was === 'sitFloor' && !this.state.busy && reason === 'stop') return;
    this._cancel(reason);
    this._detach();
    if (was === 'sitFloor' && reason !== 'userDrag') { this.standUp(); return; }
    if (was !== 'stand') this._setPose('stand');
  }

  getState() {
    const { pose, target, side, busy, task } = this.state;
    return { pose, target, side, busy, task, speed: this.speed, lastCancel: this.lastCancel || null };
  }

  // 사용자가 끌어서 옮길 때: 하던 일 취소
  onUserDrag() { this.stop('userDrag'); }

  // 화면 밖이면 기본 화면으로(디스플레이 변경 등)
  ensureVisible() {
    const displays = this.host.getDisplays();
    const b = this.host.getBounds();
    const feet = this._feet();
    if (geo.displayAt(displays, feet) && geo.visibleRatio(displays, b) >= 0.3) {
      if (this.state.pose === 'stand' && !this.state.busy) {
        const d = geo.displayAt(displays, feet);
        const gy = geo.groundWindowY(d.workArea, this.host.anchors().feet.y);
        if (b.y > gy) this.host.setPosition(b.x, gy); // 작업 영역이 줄었으면 위로 올린다
      } else if (this.state.pose === 'sitFloor' && !this.state.busy) {
        // 바닥 앉기: 작업 표시줄 높이·배율이 바뀌면 바닥선에 다시 맞춘다
        const d = geo.displayAt(displays, feet);
        const fy = geo.groundWindowY(d.workArea, floorFeetOf(this.host.anchors()).y);
        if (b.y !== fy) this.host.setPosition(b.x, fy);
      }
      return false;
    }
    this._cancel('ensureVisible');
    this._detach();
    const primary = displays.find((d) => d.primary) || displays[0];
    const p = geo.cornerWindowPos(primary.workArea, b, 'bottom-right');
    this.host.setPosition(p.x, geo.groundWindowY(primary.workArea, this.host.anchors().feet.y)); // 발이 바닥에
    this._setPose('stand');
    return true;
  }

  // ───── 내부 ─────

  async _run(task, fn) {
    if (this.host.isDragging && this.host.isDragging()) return fail('지금은 끌고 있어서 못 움직여요');
    const tk = this._cancel(task);
    this._detach();
    this.state.busy = true;
    this.state.task = task;
    let res;
    try {
      res = await fn(tk);
    } catch (err) {
      console.error(`[placement] ${task} 실패`, err);
      res = fail(err.message);
    }
    if (tk === this.token) {
      this.state.busy = false;
      this.state.task = null;
      if (this.state.pose === 'walk' || this.state.pose === 'transition') this._setPose('stand');
      this._emitState();
      // 창 위 앉기·기대기인데 대상 창 추적이 끊겼으면(실패한 명령 등) 공중에 남지 않게 바닥으로 내려온다
      if ((this.state.pose === 'sit' || this.state.pose === 'lean') && this.state.target == null && task !== 'drop') {
        this._drop('앉아 있던 창을 놓쳤어요');
      }
    }
    return res || ok('');
  }

  _cancel(by = 'unknown') {
    if (this.state.busy) this.lastCancel = { task: this.state.task, by, at: Date.now() };
    this.token++;
    // 진행 중인 프레임 반복을 멈추고 기다리던 쪽에 '취소'를 알린다(안 알리면 영원히 대기)
    if (this.timer) { clearInterval(this.timer.id); this.timer.resolve(false); this.timer = null; }
    this.host.setOpacity && this.host.setOpacity(1);
    this.state.busy = false;
    this.state.task = null;
    return this.token;
  }

  _detach() {
    if (this.state.target != null) this.tracker.untrack(this.state.target);
    this.state.target = null;
    this.state.side = null;
  }

  _setPose(pose, extra = {}) {
    this.state.pose = pose;
    this.bus.emitEvent('char.pose', { pose, ...extra });
    this._emitState();
  }

  _emitState() {
    this.bus.emitEvent('window.placement', this.getState());
  }

  // 발 위치(화면 찾기용). 발은 작업 영역 바닥선에 딱 붙으므로 2px 위를 본다.
  // (작업 표시줄 없는 모니터에서는 바닥선 = 화면 경계라, 그대로 쓰면 '화면 밖'으로 판정됨)
  _feet() {
    const b = this.host.getBounds();
    const a = this.host.anchors();
    const f = this.state.pose === 'sitFloor' ? floorFeetOf(a) : a.feet; // 바닥에 앉으면 선 발은 바닥 아래에 있다
    return { x: b.x + f.x, y: b.y + f.y - 2 };
  }

  _currentDisplay() {
    const displays = this.host.getDisplays();
    const f = this._feet();
    return geo.displayAt(displays, f) || geo.displayForRect(displays, this.host.getBounds());
  }

  // 프레임 반복. step(dt)가 true면 끝. 취소되면 false.
  _frames(tk, step) {
    return new Promise((resolve) => {
      if (tk !== this.token) { resolve(false); return; }
      let last = Date.now();
      const id = setInterval(() => {
        if (tk !== this.token) { clearInterval(id); resolve(false); return; }
        const now = Date.now();
        const dt = Math.min(0.1, (now - last) / 1000);
        last = now;
        let done = true;
        try { done = step(dt); } catch (err) { console.error('[placement] 프레임 오류', err); }
        if (done) { clearInterval(id); if (this.timer && this.timer.id === id) this.timer = null; resolve(true); }
      }, FRAME_MS);
      this.timer = { id, resolve };
    });
  }

  // 수평으로 걷기(창 x 기준)
  async _walkX(tk, toX) {
    const b0 = this.host.getBounds();
    let x = b0.x;
    const dx = toX - x;
    if (Math.abs(dx) < 1) return true;
    const dir = dx > 0 ? 'right' : 'left';
    if (this.state.pose !== 'walk' || this.state.dir !== dir) {
      this.state.dir = dir;
      this._setPose('walk', { direction: dir, speed: this.speed });
    }
    return this._frames(tk, (dt) => {
      const stepPx = this.speed * dt;
      x = dx > 0 ? Math.min(toX, x + stepPx) : Math.max(toX, x - stepPx);
      this.host.setPosition(Math.round(x), this.host.getBounds().y);
      return x === toX;
    });
  }

  // 짧은 깡충/오르기. toY: 창 y. toX를 주면 x도 함께 옮긴다.
  async _hop(tk, toY, from, to, toX) {
    const b0 = this.host.getBounds();
    const x0 = b0.x, y0 = b0.y;
    const x1 = typeof toX === 'number' ? toX : x0;
    if (Math.abs(toY - y0) < 1 && Math.abs(x1 - x0) < 1) return true;
    this.state.pose = 'transition';
    this.bus.emitEvent('char.pose', { pose: 'transition', from, to, durationMs: HOP_MS });
    const arc = Math.min(40, 10 + Math.abs(toY - y0) * 0.15);
    let t = 0;
    return this._frames(tk, (dt) => {
      t = Math.min(1, t + (dt * 1000) / HOP_MS);
      const e = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
      const y = y0 + (toY - y0) * e - arc * Math.sin(Math.PI * t);
      this.host.setPosition(Math.round(x0 + (x1 - x0) * e), Math.round(y));
      return t >= 1;
    });
  }

  async _fade(tk, from, to) {
    let t = 0;
    return this._frames(tk, (dt) => {
      t = Math.min(1, t + (dt * 1000) / FADE_MS);
      this.host.setOpacity(from + (to - from) * t);
      return t >= 1;
    });
  }

  // 바닥에 서 있지 않으면 바닥으로
  async _ensureGrounded(tk, d) {
    const a = this.host.anchors();
    const gy = geo.groundWindowY(d.workArea, a.feet.y);
    if (Math.abs(this.host.getBounds().y - gy) <= 1) return true;
    return this._hop(tk, gy, this.state.pose, 'stand');
  }

  // 발 위치 x가 화면 안에 들어오도록 창 x 제한
  _clampWinX(d, winX) {
    const a = this.host.anchors();
    const m = Math.min(80, this.host.getBounds().width / 4);
    const fx = geo.clamp(winX + a.feet.x, d.workArea.x + m, geo.right(d.workArea) - m);
    return Math.round(fx - a.feet.x);
  }

  // 화면을 넘나들며 걸어서 창 x까지(바닥 위). 끝나면 true.
  async _walkWindowTo(tk, displayId, winX) {
    const displays = this.host.getDisplays();
    const a = this.host.anchors();
    let cur = this._currentDisplay();
    const target = displays.find((d) => d.id === displayId) || cur;
    if (!(await this._ensureGrounded(tk, cur))) return false;

    if (target.id !== cur.id) {
      const path = geo.findDisplayPath(displays, cur.id, target.id);
      if (path) {
        for (let i = 1; i < path.length; i++) {
          const next = displays.find((d) => d.id === path[i]);
          const edge = geo.sharedEdge(cur, next);
          const crossFeetX = edge.dir === 'right' ? edge.x + 2 : edge.x - 3;
          if (!(await this._walkX(tk, crossFeetX - a.feet.x))) return false;
          const gy = geo.groundWindowY(next.workArea, a.feet.y);
          if (!(await this._hop(tk, gy, 'walk', 'walk'))) return false;
          this.state.pose = 'stand'; // 다음 걷기에서 walk 다시 알림
          cur = next;
        }
      } else {
        // 이어지지 않은 화면: 가장자리까지 걷고, 사라졌다가 저쪽 가장자리에서 나타난다
        const goRight = target.bounds.x + target.bounds.width / 2 > cur.bounds.x + cur.bounds.width / 2;
        const edgeFeet = goRight ? geo.right(cur.workArea) - 2 : cur.workArea.x + 1;
        if (!(await this._walkX(tk, edgeFeet - a.feet.x))) return false;
        if (!(await this._fade(tk, 1, 0))) return false;
        const enterFeet = goRight ? target.workArea.x + 1 : geo.right(target.workArea) - 2;
        this.host.setPosition(Math.round(enterFeet - a.feet.x), geo.groundWindowY(target.workArea, a.feet.y));
        if (!(await this._fade(tk, 0, 1))) return false;
        cur = target;
      }
    }
    return this._walkX(tk, this._clampWinX(target, winX));
  }

  // 앉을 위치 계산. 자리가 없으면 null.
  _sitPos(rect, a, b, displays, ratio) {
    const margin = Math.min(60, rect.width / 4);
    let seatX;
    if (ratio == null) {
      const curSeat = b.x + a.seat.x;
      seatX = geo.clamp(curSeat, rect.x + margin, geo.right(rect) - margin);
      ratio = (seatX - rect.x) / rect.width;
    } else {
      seatX = rect.x + ratio * rect.width;
    }
    const seatPt = { x: seatX, y: rect.y };
    const d = geo.displayAt(displays, seatPt);
    if (!d) return null;
    const y = Math.round(rect.y - a.seat.y);
    // 머리가 화면 위로 너무 많이 잘리면 거절
    if (y < d.bounds.y - b.height * 0.25) return null;
    return { x: Math.round(seatX - a.seat.x), y, ratio, seatPt };
  }

  _leanPos(rect, side, displays) {
    const b = this.host.getBounds();
    const a = this.host.anchors();
    const ex = side === 'right' ? b.width - a.leanElbow.x : a.leanElbow.x;
    const x = Math.round(side === 'left' ? rect.x - ex : geo.right(rect) - ex);
    const edgePt = { x: side === 'left' ? rect.x - 1 : geo.right(rect), y: Math.min(geo.bottom(rect) - 1, Math.max(rect.y, b.y + a.leanElbow.y)) };
    const feetPt = { x: x + (side === 'right' ? b.width - a.feet.x : a.feet.x), y: edgePt.y };
    const d = geo.displayAt(displays, feetPt) || geo.displayAt(displays, edgePt);
    if (!d) return null;
    if (feetPt.x < d.workArea.x || feetPt.x >= geo.right(d.workArea)) return null;
    const y = geo.groundWindowY(d.workArea, a.feet.y);
    // 바닥에 선 채 팔꿈치가 창 옆면에 닿아야 한다. 높이 떠 있는 창이면 허공에 기대지 않고 거절(F5)
    const elbowY = y + a.leanElbow.y;
    if (elbowY < rect.y + 4 || elbowY > geo.bottom(rect) - 4) return null;
    return { x, display: d, y };
  }

  _onTargetChanged(ev) {
    if (this.state.busy && this.state.approach != null && ev.hwnd === this.state.approach && (ev.state === 'minimized' || ev.state === 'closed' || !ev.rect)) {
      // 앉으러 가는 중에 그 창이 내려가면 하던 동작을 멈추고 바닥으로(F3)
      this.state.approach = null;
      this.state.approachLost = { hwnd: ev.hwnd, reason: ev.state === 'closed' ? '창이 닫혔어요' : '창이 내려갔어요' };
      this.tracker.untrack(ev.hwnd);
      this._drop(this.state.approachLost.reason);
      return;
    }
    if (this.state.target == null || ev.hwnd !== this.state.target) return;
    if (this.state.busy) return;
    if (ev.state === 'minimized' || ev.state === 'closed' || !ev.rect) {
      this._drop(ev.state === 'closed' ? '창이 닫혔어요' : '창이 내려갔어요');
      return;
    }
    const displays = this.host.getDisplays();
    if (this.state.pose === 'sit') {
      const pos = this._sitPos(ev.rect, this.host.anchors(), this.host.getBounds(), displays, this.state.ratio);
      if (!pos) { this._drop('창이 화면 밖으로 나갔어요'); return; }
      this.host.setPosition(pos.x, pos.y);
    } else if (this.state.pose === 'lean') {
      const pos = this._leanPos(ev.rect, this.state.side, displays);
      if (!pos) { this._drop('창이 화면 밖으로 나갔어요'); return; }
      this.host.setPosition(pos.x, pos.y);
    }
  }

  // 대상 창을 잃으면 가까운 화면 바닥으로 내려온다(보이지 않는 곳에 남지 않음)
  _drop(reason) {
    return this._run('drop', async (tk) => {
      if (!(await this._dropToGround(tk))) return cancelled();
      // 기대기처럼 이미 바닥 높이면 깡충이 없으므로 여기서 꼭 서기 자세를 알린다(F2)
      this._setPose('stand');
      this.bus.emitEvent('window.placementLost', { reason });
      return ok(reason);
    });
  }

  // 발 아래가 비어 있으면(끌어 놓기·위 모서리) 잠시 뒤 가장 가까운 아래 면으로 내려온다:
  // 발 아래 보이는 창 위 가장자리가 있으면 거기 걸터앉고, 없으면 바닥에 선다(F6).
  settleSoon(ms = 700) {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => { this.settleTimer = null; this._settleBelow(); }, ms);
  }

  isMidAir() {
    if (this.state.pose !== 'stand') return false;
    const displays = this.host.getDisplays();
    const f = this._feet();
    const d = geo.displayAt(displays, f) || geo.nearestDisplay(displays, f);
    if (!d) return false;
    return this.host.getBounds().y < geo.groundWindowY(d.workArea, this.host.anchors().feet.y) - 2;
  }

  _settleBelow() {
    if (this.state.busy || this.state.pose !== 'stand' || (this.host.isDragging && this.host.isDragging())) return null;
    if (!this.isMidAir()) return null;
    const a = this.host.anchors();
    const b = this.host.getBounds();
    const fx = b.x + a.feet.x, fy = b.y + a.feet.y;
    const displays = this.host.getDisplays();
    let list = [];
    try { list = this.tracker.listWindows({ includeMinimized: false }) || []; } catch { list = []; }
    const below = list.filter((w) => w.rect && !w.minimized && !w.maximized && w.rect.x <= fx && fx < geo.right(w.rect) && w.rect.y >= fy - 2
      && geo.topEdgeVisible(list, w, fx - 30, fx + 30)).sort((p, q) => p.rect.y - q.rect.y);
    for (const w of below) {
      const pos = this._sitPos(w.rect, a, b, displays, (fx - w.rect.x) / w.rect.width);
      if (!pos) continue;
      return this._run('settle', async (tk) => {
        if (!(await this._hop(tk, pos.y, 'stand', 'sit', pos.x))) return cancelled();
        this.state.target = Number(w.hwnd);
        this.state.ratio = pos.ratio;
        this.tracker.track(w.hwnd);
        this._setPose('sit', { target: Number(w.hwnd) });
        return ok('창 위에 내려앉았어요');
      });
    }
    return this._run('settle', async (tk) => {
      if (!(await this._dropToGround(tk))) return cancelled();
      this._setPose('stand');
      return ok('바닥으로 내려왔어요');
    });
  }

  async _dropToGround(tk) {
    const displays = this.host.getDisplays();
    const a = this.host.anchors();
    const b = this.host.getBounds();
    const feet = this._feet();
    const d = geo.displayAt(displays, feet) || geo.nearestDisplay(displays, feet);
    const x = this._clampWinX(d, b.x);
    const gy = geo.groundWindowY(d.workArea, a.feet.y);
    if (!geo.displayAt(displays, { x: x + a.feet.x, y: b.y + a.seat.y })) {
      // 지금 위치가 화면 밖이면 바로 옮긴 뒤 내려앉는다
      this.host.setPosition(x, Math.max(d.workArea.y, gy - 60));
    }
    const from = this.state.pose === 'walk' ? 'stand' : this.state.pose;
    return this._hop(tk, gy, from, 'stand', x);
  }

  _scheduleRoam() {
    this._clearRoam();
    const delay = 12000 + Math.random() * 28000;
    this.roamTimer = setTimeout(() => this._roamOnce(), delay);
  }

  _clearRoam() { clearTimeout(this.roamTimer); this.roamTimer = null; }

  async _roamOnce() {
    if (!this.settings.get('window.roam')) return;
    const idle = this.state.pose === 'stand' && !this.state.busy
      && !this.host.isHidden() && !(this.host.isDragging && this.host.isDragging());
    if (idle) {
      const displays = this.host.getDisplays();
      const cur = this._currentDisplay();
      const t = geo.pickRoamTarget(displays, cur.id, this._feet().x, Math.random, { allowCross: true });
      const a = this.host.anchors();
      await this._run('roam', (tk) => this._walkWindowTo(tk, t.displayId, t.x - a.feet.x).then(() => ok('')));
    }
    if (this.settings.get('window.roam')) this._scheduleRoam();
  }

  dispose() {
    clearTimeout(this.settleTimer);
    this._cancel('dispose');
    this._clearRoam();
    this._detach();
  }
}

// 바닥 앉기 자세의 발끝(창 DIP). 렌더러가 알려 주지 않았으면 엉덩이~발 사이 45% 지점으로 어림한다.
function floorFeetOf(a) {
  if (a.floorFeet && Number.isFinite(a.floorFeet.y)) return a.floorFeet;
  const seat = a.seat || { x: a.feet.x, y: a.feet.y * 0.64 };
  return { x: a.feet.x, y: Math.round(seat.y + (a.feet.y - seat.y) * 0.45) };
}

const ok = (message) => ({ ok: true, message });
const fail = (message) => ({ ok: false, message });
const cancelled = () => ({ ok: false, message: '다른 동작으로 바뀌었어요', cancelled: true });

module.exports = { Placement, floorFeetOf };
