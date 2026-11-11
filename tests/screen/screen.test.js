'use strict';
// 화면 함께 보기 핵심 로직 시험(Electron 없이). 모의 시계·모의 LLM 사용 — 실제 화면·LLM 검증은 문서의 실측 기록 참고.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createDetector } = require('../../app/main/screen/detector');
const policy = require('../../app/main/screen/policy');
const { createScreenCore, parseObservation, usageFrom, questionScope } = require('../../app/main/screen/core');

const W = 128; const H = 72;
function frame(fill = 200, rect = null, val = 20) {
  const g = new Uint8Array(W * H).fill(fill);
  if (rect) for (let y = rect.y; y < rect.y + rect.h; y++) for (let x = rect.x; x < rect.x + rect.w; x++) g[y * W + x] = val;
  return g;
}

function fakeBus() {
  const b = new EventEmitter();
  b.events = [];
  b.emitEvent = (type, p = {}) => { const ev = { type, ts: Date.now(), ...p }; b.events.push(ev); b.emit(type, ev); return ev; };
  return b;
}
function fakeSettings(init = {}) {
  const v = { 'screen.reactLevel': 5, focusMode: false, ...init };
  return { get: (k) => v[k], set: (k, x) => { v[k] = x; } };
}

test('detector: 정지 화면은 사건 없음, 창이 열리면 안정 후 change 사건', () => {
  const d = createDetector();
  let t = 0;
  const evs = [];
  const push = (g) => { const e = d.push({ t: (t += 200), gray: g, w: W, h: H }); if (e) evs.push(e); };
  for (let i = 0; i < 10; i++) push(frame());
  assert.equal(evs.length, 0);
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  push(win); push(win); push(win); push(win);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'change');
  assert.ok(evs[0].magnitude > 0.1 && evs[0].big);
  // 닫히면 다시 change
  push(frame()); push(frame()); push(frame());
  assert.equal(evs.length, 2);
});

test('detector: 작은 변화(글자 몇 자)도 감지, 잠깐 떴다 사라지면 transient', () => {
  const d = createDetector();
  let t = 0;
  const evs = [];
  const push = (g) => { const e = d.push({ t: (t += 200), gray: g, w: W, h: H }); if (e) evs.push(e); };
  push(frame()); push(frame());
  const typed = frame(200, { x: 10, y: 10, w: 12, h: 2 }, 150); // 24화소, 차이 50
  push(typed); push(typed); push(typed);
  assert.equal(evs[0].type, 'change');
  assert.ok(!evs[0].big);
  // 0.2초만 나타난 팝업
  push(frame(200, { x: 10, y: 10, w: 12, h: 2 }, 150));
  push(frame(200, { x: 60, y: 30, w: 30, h: 20 }));
  push(frame(200, { x: 10, y: 10, w: 12, h: 2 }, 150));
  assert.equal(evs[1].type, 'transient');
});

function noise(seed) {
  const g = new Uint8Array(W * H);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < g.length; i++) { x = (x * 1103515245 + 12345) >>> 0; g[i] = x >>> 24; }
  return g;
}

test('detector: 계속 움직이는 화면(영상)은 maxMotionMs마다 연속 사건', () => {
  const d = createDetector({ maxMotionMs: 3000 });
  let t = 0;
  let n = 0;
  d.push({ t: 0, gray: frame(), w: W, h: H });
  for (let i = 0; i < 50; i++) {
    const e = d.push({ t: (t += 200), gray: noise(i + 1), w: W, h: H });
    if (e && e.continuous) n++;
  }
  assert.ok(n >= 2 && n <= 4, `continuous events ${n}`);
});

test('policy: 반응량별 최소 간격·시간당 상한, 사용률 감속/중지', () => {
  const base = { now: 10 * 60_000, trigger: 'event', magnitude: 0.2, level: 5, recentAnalyses: [], lastAnalysisAt: 0, lastUserAt: 0 };
  assert.equal(policy.shouldAnalyze(base).ok, true);
  assert.equal(policy.shouldAnalyze({ ...base, lastAnalysisAt: base.now - 10_000 }).reason, 'min-gap');
  assert.equal(policy.shouldAnalyze({ ...base, usage: 0.85 }).reason, 'usage>=80%');
  assert.equal(policy.shouldAnalyze({ ...base, usage: 0.6, lastAnalysisAt: base.now - 60_000 }).reason, 'min-gap'); // 45s×2
  assert.equal(policy.shouldAnalyze({ ...base, level: 0 }).reason, 'level0-idle');
  assert.equal(policy.shouldAnalyze({ ...base, level: 0, lastUserAt: base.now - 60_000 }).ok, true);
  assert.equal(policy.shouldAnalyze({ ...base, blocked: 'rate_limited' }).ok, false);
  const many = Array.from({ length: 18 }, (_, i) => base.now - i * 60_000);
  assert.equal(policy.shouldAnalyze({ ...base, recentAnalyses: many }).reason, 'hourly-cap');
  assert.equal(policy.shouldAnalyze({ ...base, trigger: 'baseline', changedSinceAnalysis: false }).reason, 'unchanged');
  assert.equal(policy.shouldReact({ now: 0, level: 5, interest: 9, focusMode: true }).ok, false);
  assert.equal(policy.shouldReact({ now: 0, level: 0, interest: 10 }).ok, false);
});

test('parseObservation / usageFrom', () => {
  assert.deepEqual(parseObservation('관찰: 메모장이 열렸다.\n흥미: 3'), { obs: '메모장이 열렸다.', interest: 3 });
  assert.equal(parseObservation('그냥 바탕화면').obs, '그냥 바탕화면');
  assert.equal(usageFrom({ fiveHour: 23, sevenDay: 6 }), 0.23);
  assert.equal(usageFrom({ windowPct: 12, weeklyPct: 93 }), 0.93);
  assert.equal(usageFrom({ five_hour: { utilization: 0.9 } }), 0.9);
});

// ───── core 통합(모의 LLM) ─────
function makeCore({ level = 5, llmDelay = 50, conv = {} } = {}) {
  const bus = fakeBus();
  const settings = fakeSettings({ 'screen.reactLevel': level });
  const calls = [];
  const llm = {
    chat: ({ images, signal, purpose }) => new Promise((resolve, reject) => {
      calls.push({ images, purpose, at: Date.now() });
      const t = setTimeout(() => resolve({ text: '관찰: 메모장 창이 열렸다.\n흥미: 2' }), llmDelay);
      signal && signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.kind = 'cancelled'; reject(e); });
    }),
  };
  const modules = { llm, conversation: { lastUserAt: () => 0, isBusy: () => false, ...conv } };
  const core = createScreenCore({ bus, settings, mods: () => modules });
  return { core, bus, settings, calls, modules };
}

async function feed(core, token, frames, { jpeg = true } = {}) {
  for (const g of frames) {
    const t = Date.now();
    const r = core.onFrame(token, { t, gray: g, w: W, h: H });
    if (jpeg && r.wantJpeg) core.onJpeg(token, { t, base64: Buffer.from(`jpeg-${t}`).toString('base64'), w: 1280, h: 720 });
    await new Promise((r2) => setTimeout(r2, 5));
  }
}

test('core: 변화 사건 → LLM 1회 → 관찰 저장 → getContextText', async () => {
  const { core, calls, bus } = makeCore();
  const { token } = core.begin({ displayId: 1, label: '1번 모니터' });
  core.onJpeg(token, { t: Date.now(), base64: Buffer.from('a').toString('base64') });
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  await feed(core, token, [frame(), frame(), win, win, win, win]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].purpose, 'screen');
  assert.equal(calls[0].images[0].mime, 'image/jpeg');
  const txt = core.getContextText();
  assert.match(txt, /최근 화면 관찰/);
  assert.match(txt, /메모장 창이 열렸다/);
  assert.ok(bus.events.some((e) => e.type === 'screen.observation'));
  const s = core.stats();
  assert.equal(s.analysesSent, 1);
  assert.ok(s.changeToObservationMs.median > 0);
});

test('core: 중지하면 진행 중 분석 취소·모든 화면 정보 삭제·이후 전송 없음', async () => {
  const { core, calls } = makeCore({ llmDelay: 300 });
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now(), base64: 'YQ==' });
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  await feed(core, token, [frame(), frame(), win, win, win, win]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.length, 1);
  assert.equal(core._internals().inflight, true);
  core.end('user');
  assert.equal(core._internals().inflight, false);
  assert.equal(core._internals().ringLen, 0);
  assert.equal(core.getContextText(), '');
  assert.equal(core.getObservations().length, 0);
  // 옛 토큰으로 온 프레임은 거절하고 캡처 창에 중지 지시
  const r = core.onFrame(token, { t: Date.now(), gray: win, w: W, h: H });
  assert.equal(r.stop, true);
  assert.equal(core.onJpeg(token, { base64: 'YQ==' }).stop, true);
  await new Promise((r2) => setTimeout(r2, 350));
  assert.equal(calls.length, 1, '중지 후 새 전송 없음');
  assert.deepEqual(await core.captureForQuestion(), []);
  assert.equal((await core.analyzeNow({ question: '봤어?' })).ok, false);
});

test('core: 캡처 대기 중에 중지되면 LLM을 호출하지 않는다(epoch 확인)', async () => {
  const { core, calls } = makeCore();
  const { token } = core.begin({ displayId: 1 });
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  // JPEG를 주지 않아 분석이 새 프레임을 기다리게 한다
  await feed(core, token, [frame(), frame(), win, win, win, win], { jpeg: false });
  core.end('user');
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(calls.length, 0);
});

test('core: "방금/봤어" 질문은 지금 화면(첫째) + 변화 직전(둘째) 2장, 이름표 포함', async () => {
  const { core, calls } = makeCore({ level: 0 });
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now() - 10, base64: Buffer.from('before').toString('base64') });
  await new Promise((r) => setTimeout(r, 20));
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  await feed(core, token, [frame(), frame(), win, win, win, win]);
  // 반응량 0 + 대화 없음 → 배경 분석 없음
  assert.equal(calls.length, 0);
  const p = core.analyzeNow({ question: '방금 저거 봤어?' });
  await feed(core, token, [win, win]);
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, 2);
  assert.match(calls[0].images[0].label, /^지금 화면/);
  assert.match(calls[0].images[1].label, /^변화 직전 화면/);
  assert.equal(Buffer.from(calls[0].images[1].base64, 'base64').toString(), 'before');
});

test('core: 한도 오류 후 배경 분석 중지(재시도 없음)', async () => {
  const { core, calls, modules } = makeCore();
  modules.llm.chat = async () => { calls.push(1); const e = new Error('limit'); e.kind = 'rate_limited'; throw e; };
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now(), base64: 'YQ==' });
  const a = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  const b = frame(200, { x: 60, y: 30, w: 60, h: 30 });
  await feed(core, token, [frame(), frame(), a, a, a, a]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(core.status().blocked, 'rate_limited');
  await feed(core, token, [b, b, b, b, frame(), frame(), frame()]);
  core.tick();
  assert.equal(calls.length, 1);
});

test('core: 화면 자발 반응은 gate와 반응량을 따른다', async () => {
  async function run(gateOk, level) {
    let spoke = 0;
    const { core, modules } = makeCore({
      level,
      conv: { speakSpontaneous: async () => { spoke++; return { spoken: true, text: '오' }; } },
    });
    modules.llm.chat = async () => ({ text: '관찰: 고양이 영상이 재생된다.\n흥미: 9' });
    modules.proactive = { gate: () => (gateOk ? { ok: true } : { ok: false, reason: 'focus' }) };
    const { token } = core.begin({ displayId: 1 });
    core.onJpeg(token, { t: Date.now(), base64: 'YQ==' });
    const a = frame(200, { x: 30, y: 20, w: 50, h: 30 });
    await feed(core, token, [frame(), frame(), a, a, a, a]);
    await new Promise((r) => setTimeout(r, 30));
    return { spoke, stats: core.stats() };
  }
  assert.equal((await run(false, 10)).spoke, 0, '집중 모드(gate 거절)면 말하지 않음');
  assert.equal((await run(true, 10)).spoke, 1);
  const r0 = await run(true, 0);
  assert.equal(r0.spoke, 0, '반응량 0: 자발 반응 없음');
  assert.equal(r0.stats.analysesSent, 0, '반응량 0 + 대화 없음: 배경 분석도 없음');
});

test('core: 변화 직전 프레임은 링 버퍼(30초)가 지나도(60초 이내) 직접 질문에 쓰인다, 굵은 글씨 표시는 지운다', async () => {
  const { core, calls, modules } = makeCore({ level: 0 });
  modules.llm.chat = async (o) => { calls.push(o); return { text: '**파란** 창이 떴어' }; };
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now() - 10, base64: Buffer.from('before').toString('base64') });
  await new Promise((r) => setTimeout(r, 20));
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  await feed(core, token, [frame(), frame(), win, win, win, win]);
  // 링 버퍼를 새 프레임 40장으로 밀어낸다(오래된 'before' 프레임이 빠지도록 시각을 미래로)
  for (let i = 0; i < 40; i++) core.onJpeg(token, { t: Date.now() + 31_000 + i, base64: Buffer.from(`x${i}`).toString('base64') });
  const r = await core.analyzeNow({ question: '방금 뭐였지?' });
  assert.equal(r.ok, true);
  assert.equal(calls[0].images.length, 2);
  assert.equal(Buffer.from(calls[0].images[1].base64, 'base64').toString(), 'before');
  assert.ok(!core.getObservations().some((o) => o.text.includes('**')));
});

test('F1: 질문 종류 판별 — 지금/화면에 뭐 있어 → 지금만, 방금/봤어 → 과거 포함', () => {
  assert.equal(questionScope('화면에 뭐 있어?'), 'now');
  assert.equal(questionScope('지금 뭐 떠 있어?'), 'now');
  assert.equal(questionScope('방금 뭐였지?'), 'past');
  assert.equal(questionScope('지금 저거 봤어?'), 'past');
  assert.equal(questionScope('화면 바뀌었어?'), 'past');
  assert.equal(questionScope(''), 'auto');
});

test('F1: 사과→자동차→바나나 후 "화면에 뭐 있어?" → 지금(바나나) 1장만', async () => {
  const { core, calls } = makeCore({ level: 0 });
  const { token } = core.begin({ displayId: 1 });
  const scenes = { apple: frame(200, { x: 40, y: 20, w: 40, h: 25 }, 90), car: frame(60), banana: frame(200, { x: 40, y: 20, w: 40, h: 25 }, 210) };
  const tag = (name) => Buffer.from(name).toString('base64');
  const show = async (name, n = 5) => {
    for (let i = 0; i < n; i++) {
      const t = Date.now();
      const r = core.onFrame(token, { t, gray: scenes[name], w: W, h: H });
      core.onJpeg(token, { t, base64: tag(name), w: 1280, h: 720 });
      void r;
      await new Promise((r2) => setTimeout(r2, 5));
    }
  };
  await show('apple'); await show('car'); await show('banana');
  const now = await core.captureForQuestion({ question: '화면에 뭐 있어?' });
  assert.equal(now.length, 1);
  assert.equal(Buffer.from(now[0].base64, 'base64').toString(), 'banana');
  const past = await core.captureForQuestion({ question: '방금 뭐가 바뀌었어?' });
  assert.equal(past.length, 2);
  assert.equal(Buffer.from(past[0].base64, 'base64').toString(), 'banana');
  assert.equal(Buffer.from(past[1].base64, 'base64').toString(), 'car', '직전 = 가장 최근 변화(자동차→바나나)의 직전');
  assert.equal(calls.length, 0);
});

test('F1: 60초가 지난 변화의 직전 화면은 붙이지 않는다', async () => {
  let clock = 1_000_000;
  const bus = fakeBus();
  const core = createScreenCore({ bus, settings: fakeSettings({ 'screen.reactLevel': 0 }), mods: () => ({}), now: () => clock });
  const { token } = core.begin({ displayId: 1 });
  const a = frame(); const b = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  for (const g of [a, a, b, b, b, b]) { clock += 200; core.onFrame(token, { t: clock, gray: g, w: W, h: H }); core.onJpeg(token, { t: clock, base64: 'YQ==' }); }
  assert.equal((await core.captureForQuestion({ question: '방금 뭐였지?' })).length, 2);
  clock += 61_000;
  core.onJpeg(token, { t: clock, base64: 'Yg==' });
  assert.equal((await core.captureForQuestion({ question: '방금 뭐였지?' })).length, 1);
});

test('F1: 흰 바탕 위 글자·그림 교체(넓은 영역, 적은 화소)도 큰 변화', () => {
  const d = createDetector();
  let t = 0;
  const evs = [];
  const base = frame(240);
  // 화면 30% 넓이 창 안에서 글자·그림 일부(약 3%)만 바뀜
  const scene = (seed) => { const g = frame(240); for (let k = 0; k < 280; k++) { const x = 20 + ((k * 37 + seed * 11) % 60); const y = 10 + ((k * 17 + seed * 5) % 40); g[y * W + x] = 60; } return g; };
  for (const g of [base, base, scene(1), scene(1), scene(1), scene(1), scene(2), scene(2), scene(2), scene(2)]) { const e = d.push({ t: (t += 200), gray: g, w: W, h: H }); if (e) evs.push(e); }
  const ch = evs.filter((e) => e.type === 'change');
  assert.equal(ch.length, 2);
  assert.ok(ch.every((e) => e.magnitude < 0.12), '화소 비율은 기존 기준(12%) 미만');
  assert.ok(ch.every((e) => e.big), '넓은 영역 내용 변화는 큰 변화');
});

test('F2: 집중 모드에서는 배경 화면 분석 LLM 호출 없음, 직접 질문은 허용', async () => {
  const { core, calls, settings } = makeCore({ level: 7.5 });
  settings.set('focusMode', true);
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now(), base64: 'YQ==' });
  const a = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  const b = frame(60);
  await feed(core, token, [frame(), frame(), a, a, a, a, b, b, b, b]);
  core.tick();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls.length, 0);
  assert.ok(core.stats().skipped.focus >= 1);
  const r = core.analyzeNow({ question: '화면에 뭐 있어?' });
  await feed(core, token, [b, b]);
  assert.equal((await r).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, 1);
  assert.equal(policy.shouldAnalyze({ now: 1e6, trigger: 'event', magnitude: 0.5, level: 10, focusMode: true }).reason, 'focus');
});

test('모니터 번호: 주 모니터 1번, 창 모듈 순서 우선, 없으면 주 모니터→Windows 번호→좌표', () => {
  const { orderDisplays } = require('../../app/main/screen/displays');
  const mk = (id, x, w, h, primary, number, sf = 1) => ({ id, bounds: { x, y: 0, width: w, height: h }, scaleFactor: sf, size: { width: w * sf, height: h * sf }, primary, number });
  const left = mk(11, -1920, 1920, 1080, false, 2);
  const prim = mk(22, 0, 1707, 960, true, 1, 1.5);
  const a = orderDisplays([left, prim], null);
  assert.deepEqual(a.map((d) => d.id), [22, 11]);
  assert.equal(a[0].name, '1번 모니터 (주 모니터) — 2560.5×1440 @150%'.replace('2560.5', String(1707 * 1.5)));
  assert.match(a[1].name, /^2번 모니터 — 1920×1080$/);
  // 창 모듈 순서가 있으면 그대로
  assert.deepEqual(orderDisplays([prim, left], [{ id: 22 }, { id: 11 }]).map((d) => d.id), [22, 11]);
  // 창 모듈 목록이 어긋나면(모니터 변경 직후) 기본 규칙
  assert.deepEqual(orderDisplays([left, prim], [{ id: 99 }]).map((d) => d.id), [22, 11]);
  const r = mk(33, 2000, 1920, 1080, false, 3);
  assert.deepEqual(orderDisplays([r, left, prim], null).map((d) => d.index), [1, 2, 3]);
  assert.deepEqual(orderDisplays([r, left, prim], null).map((d) => d.id), [22, 11, 33]);
});
