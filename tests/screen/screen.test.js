'use strict';
// 화면 함께 보기 핵심 로직 시험(Electron 없이). 모의 시계·모의 LLM 사용 — 실제 화면·LLM 검증은 문서의 실측 기록 참고.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createDetector } = require('../../app/main/screen/detector');
const policy = require('../../app/main/screen/policy');
const { createScreenCore, parseObservation, usageFrom } = require('../../app/main/screen/core');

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

test('core: 직접 질문은 큰 변화 직전 + 지금 화면 2장', async () => {
  const { core, calls } = makeCore({ level: 0 });
  const { token } = core.begin({ displayId: 1 });
  core.onJpeg(token, { t: Date.now() - 10, base64: Buffer.from('before').toString('base64') });
  await new Promise((r) => setTimeout(r, 20));
  const win = frame(200, { x: 30, y: 20, w: 50, h: 30 });
  await feed(core, token, [frame(), frame(), win, win, win, win]);
  // 반응량 0 + 대화 없음 → 배경 분석 없음
  assert.equal(calls.length, 0);
  const p = core.analyzeNow({ question: '지금 저거 봤어?' });
  await feed(core, token, [win, win]);
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, 2);
  assert.equal(Buffer.from(calls[0].images[0].base64, 'base64').toString(), 'before');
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

test('core: 큰 변화 직전 프레임은 링 버퍼(30초)가 지나도 직접 질문에 쓰인다, 굵은 글씨 표시는 지운다', async () => {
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
  assert.equal(Buffer.from(calls[0].images[0].base64, 'base64').toString(), 'before');
  assert.ok(!core.getObservations().some((o) => o.text.includes('**')));
});
