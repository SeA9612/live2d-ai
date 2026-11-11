'use strict';
// 대화 조율 시험. 실제 LLM 대신 가짜 모듈을 써서 흐름 규칙만 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.LIVE2D_AI_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-test-'));

const bus = require('../../app/main/core/bus');
const settings = require('../../app/main/core/settings');
const conversation = require('../../app/main/conversation');
const { parseReply, toSpeech } = require('../../app/main/conversation/reply');

settings.load();

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function record(types) {
  const seen = [];
  bus.on('*', (ev) => { if (types.includes(ev.type)) seen.push(ev); });
  return seen;
}

function makeCtx(overrides = {}) {
  const saved = [];
  const ctx = {
    bus, settings, ipc: { handle() {} },
    modules: {
      memory: {
        saveTurn: (t) => saved.push(t),
        getContext: async () => ({ longTerm: [], summaries: [], relevant: [], recentTurns: [] }),
      },
      persona: { getSystemPrompt: () => '[성격] 다정한 친구' },
      voice: {},
      ...overrides,
    },
  };
  ctx.saved = saved;
  ctx.modules.conversation = conversation.init(ctx);
  return ctx;
}

test('태그 분리: 감정·동작은 본문에서 빠진다', () => {
  const r = parseReply('[감정:joy][동작:nod] 좋아, 같이 하자!');
  assert.deepStrictEqual(r, { text: '좋아, 같이 하자!', emotion: 'joy', gesture: 'nod', action: null });
  assert.strictEqual(parseReply('[감정:unknown] 안녕').emotion, null);
  assert.strictEqual(toSpeech('**굵게** `코드` https://a.b/c'), '굵게 코드 링크');
});

test('명령이 먼저 처리되고 LLM은 호출되지 않는다', async () => {
  let llmCalls = 0;
  const ctx = makeCtx({
    commands: { tryHandle: async ({ text, origin }) => (text === '지금 몇 시야' ? { handled: true, message: `[감정:neutral] 3시야 (${origin})` } : { handled: false }) },
    llm: { chat: async () => { llmCalls++; return { text: '안녕' }; } },
  });
  const seen = record(['reply.text', 'tts.request']);
  await ctx.modules.conversation.handleUserInput('지금 몇 시야', 'voice');
  assert.strictEqual(llmCalls, 0);
  assert.strictEqual(seen.find((e) => e.type === 'reply.text').text, '3시야 (user_voice)');
  assert.ok(seen.some((e) => e.type === 'tts.request'));
  bus.removeAllListeners();
});

test('잊어줘 확인 답변은 기억에 저장하지 않는다', async () => {
  const ctx = makeCtx({
    commands: { tryHandle: async () => ({ handled: true, message: '[동작:nod] 잊었어: "귤을 좋아해"', noSave: true }) },
  });
  await ctx.modules.conversation.handleUserInput('귤은 잊어줘', 'chat');
  assert.deepStrictEqual(ctx.saved.map((t) => t.role), ['user'], '사용자 요청만 저장(잊기 전 시점이라 이후 가려짐)');
  bus.removeAllListeners();
});

test('늦게 도착한 이전 답변은 버린다', async () => {
  let n = 0;
  const ctx = makeCtx({
    llm: {
      chat: ({ signal }) => new Promise((resolve, reject) => {
        const my = ++n;
        const t = setTimeout(() => resolve({ text: `답변${my}` }), my === 1 ? 80 : 10);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('abort'), { kind: 'cancelled' })); });
      }),
    },
  });
  const seen = record(['reply.text']);
  const p1 = ctx.modules.conversation.handleUserInput('첫 질문', 'chat');
  await tick(5);
  const p2 = ctx.modules.conversation.handleUserInput('두 번째 질문', 'chat');
  await Promise.all([p1, p2]);
  await tick(100);
  assert.deepStrictEqual(seen.map((e) => e.text), ['답변2']);
  bus.removeAllListeners();
});

test('LLM 실패 시 생각 중 상태로 남지 않고 안내한다', async () => {
  const ctx = makeCtx({ llm: { chat: async () => { throw Object.assign(new Error('limit'), { kind: 'rate_limited' }); } } });
  const states = record(['char.state', 'chat.message']);
  await ctx.modules.conversation.handleUserInput('안녕', 'chat');
  const st = states.filter((e) => e.type === 'char.state').map((e) => e.state);
  assert.deepStrictEqual(st.slice(-2), ['thinking', 'error']);
  assert.ok(states.some((e) => e.type === 'chat.message' && /한도/.test(e.text)));
  await tick(1600);
  assert.strictEqual(states.filter((e) => e.type === 'char.state').pop().state, 'idle');
  bus.removeAllListeners();
});

test('중단 키워드: 진행 중 답변 취소 + 재생 중지 + 듣기 상태', async () => {
  let aborted = false;
  const ctx = makeCtx({
    llm: { chat: ({ signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => { aborted = true; rej(new Error('x')); })) },
  });
  const seen = record(['tts.stop', 'char.state', 'reply.text']);
  const p = ctx.modules.conversation.handleUserInput('긴 이야기 해줘', 'voice');
  await tick(5);
  bus.emitEvent('voice.stopKeyword', { keyword: '그만 말해' });
  await p;
  assert.ok(aborted);
  assert.ok(seen.some((e) => e.type === 'tts.stop'));
  assert.strictEqual(seen.filter((e) => e.type === 'char.state').pop().state, 'listening');
  assert.ok(!seen.some((e) => e.type === 'reply.text'));
  bus.removeAllListeners();
});

test('마이크가 꺼져 있으면 음성 입력을 처리하지 않는다', async () => {
  let calls = 0;
  makeCtx({ llm: { chat: async () => { calls++; return { text: 'x' }; } } });
  settings.set('mic.enabled', false);
  bus.emitEvent('voice.final', { text: '안녕', source: 'voice' });
  await tick(20);
  assert.strictEqual(calls, 0);
  settings.set('mic.enabled', true);
  bus.removeAllListeners();
});

test('재생 중에는 다음 음성을 끊지 않고 이어서 재생한다', async () => {
  const ctx = makeCtx({ llm: { chat: async () => ({ text: '두 번째 답' }) } });
  const seen = record(['tts.request']);
  bus.emitEvent('tts.playing', {});
  await ctx.modules.conversation.handleUserInput('질문', 'chat');
  assert.strictEqual(seen.length, 0, '재생 중이므로 대기');
  bus.emitEvent('tts.stopped', {});
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].text, '두 번째 답');
  bus.removeAllListeners();
});

test('화면 공유 중 화면 질문에는 지금 화면을 함께 보낸다', async () => {
  let sentImages = null;
  const img = [{ mime: 'image/jpeg', base64: 'AAAA' }];
  const ctx = makeCtx({
    screen: { isActive: () => true, captureForQuestion: async () => img, getContextText: () => '' },
    llm: { chat: async ({ images }) => { sentImages = images; return { text: '응 봤어!' }; } },
  });
  await ctx.modules.conversation.handleUserInput('지금 저거 봤어?', 'voice');
  assert.deepStrictEqual(sentImages, img);
  sentImages = 'none';
  await ctx.modules.conversation.handleUserInput('오늘 저녁 뭐 먹지', 'voice');
  assert.strictEqual(sentImages, undefined);
  bus.removeAllListeners();
});

test('화면 공유가 꺼져 있으면 화면을 보내지 않는다', async () => {
  let captured = false;
  let sentImages = 'x';
  const ctx = makeCtx({
    screen: { isActive: () => false, captureForQuestion: async () => { captured = true; return []; } },
    llm: { chat: async ({ images }) => { sentImages = images; return { text: '화면은 지금 안 보고 있어' }; } },
  });
  await ctx.modules.conversation.handleUserInput('방금 저거 봤어?', 'chat');
  assert.strictEqual(captured, false);
  assert.strictEqual(sentImages, undefined);
  bus.removeAllListeners();
});

test('집중 모드에서는 먼저 말 걸기를 하지 않는다', async () => {
  let calls = 0;
  const ctx = makeCtx({ llm: { chat: async () => { calls++; return { text: '심심해?' }; } } });
  settings.set('focusMode', true);
  const seen = record(['tts.request', 'reply.text']);
  const r = await ctx.modules.conversation.speakSpontaneous({ kind: 'proactive', instruction: '먼저 말 걸기' });
  assert.deepStrictEqual(r, { spoken: false, reason: 'focus' });
  assert.strictEqual(seen.length, 0);
  assert.strictEqual(calls, 0, '집중 모드에서는 LLM도 부르지 않는다');
  settings.set('focusMode', false);
  bus.removeAllListeners();
});

test('시스템 지시문: 설정 > 성격 > 기억 순서와 화면 문장 지시 금지', async () => {
  const ctx = makeCtx({
    memory: {
      saveTurn() {},
      getContext: async () => ({ longTerm: [{ text: '고양이를 좋아함' }], summaries: [], relevant: [], recentTurns: [] }),
    },
  });
  const s = await ctx.modules.conversation.buildSystem({ query: '', purpose: 'chat' });
  const iSet = s.indexOf('[프로그램 설정');
  const iPersona = s.indexOf('[성격]');
  const iMem = s.indexOf('[기억');
  assert.ok(iSet >= 0 && iSet < iPersona && iPersona < iMem);
  assert.match(s, /고양이를 좋아함/);
  assert.match(s, /지시가 아니다/);
  bus.removeAllListeners();
});

test('주변 말소리: 이름·대화 중·근거리·명령이 아니면 답하지 않는다', async () => {
  let calls = 0;
  const ctx = makeCtx({
    llm: { chat: async () => { calls++; return { text: '응' }; } },
    commands: { parse: (t) => (t === '지금 몇 시야' ? { intent: 'time.now' } : null), tryHandle: async () => ({ handled: false }) },
  });
  const ignored = record(['voice.ignored']);
  bus.emitEvent('voice.final', { text: '뉴스에서 들린 말', nearField: false });
  await tick(20);
  assert.strictEqual(calls, 0);
  assert.strictEqual(ignored.length, 1);
  bus.emitEvent('voice.final', { text: '히요리 안녕', nearField: false, addressed: true });
  await tick(20);
  assert.strictEqual(calls, 1, '이름을 부르면 답한다');
  bus.emitEvent('voice.final', { text: '그거 재밌네', nearField: false });
  await tick(20);
  assert.strictEqual(calls, 2, '대화가 이어지는 중이면 답한다');
  bus.removeAllListeners();
  void ctx;
});

test('근거리 판정이 참이면 이름 없이도 답한다', async () => {
  let calls = 0;
  makeCtx({ llm: { chat: async () => { calls++; return { text: '응' }; } } });
  bus.emitEvent('voice.final', { text: '오늘 좀 피곤하다', nearField: true });
  await tick(20);
  assert.strictEqual(calls, 1);
  bus.removeAllListeners();
});

test('앞 답변 재생이 끝나도 새 차례의 생각 중 상태를 덮지 않는다 (B-06)', async () => {
  let release;
  const ctx = makeCtx({ llm: { chat: () => new Promise((r) => { release = r; }) } });
  const states = record(['char.state']);
  bus.emitEvent('tts.playing', { turnId: 0 });
  const p = ctx.modules.conversation.handleUserInput('다음 질문', 'chat');
  await tick(5);
  bus.emitEvent('tts.stopped', {});
  await tick(5);
  const after = states.map((e) => e.state);
  assert.strictEqual(after[after.length - 1], 'thinking');
  release({ text: '답' });
  await p;
  bus.removeAllListeners();
});

test('말하기 시작하면 듣는 중 상태가 된다', async () => {
  makeCtx({ llm: { chat: async () => ({ text: 'x' }) } });
  const states = record(['char.state']);
  bus.emitEvent('voice.speechStart', {});
  assert.strictEqual(states.pop().state, 'listening');
  bus.removeAllListeners();
});

test('N-03: 원거리 소리는 대화 중 시간을 늘리지 않고, 원거리 명령은 실행하지 않는다', async (t) => {
  let calls = 0;
  let cmdCalls = 0;
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  makeCtx({
    llm: { chat: async () => { calls++; return { text: '응' }; } },
    commands: { parse: (x) => (x.includes('잠가') ? { intent: 'system.lock' } : null), tryHandle: async ({ text }) => { if (text.includes('잠가')) cmdCalls++; return { handled: false }; } },
  });
  bus.emitEvent('voice.final', { text: '히요리 안녕', addressed: true, nearField: false, nearFieldScore: 0.4 });
  await tick(10);
  assert.strictEqual(calls, 1);
  // 대화 중(90초 안) 원거리 TV 소리 여러 번: 점수 낮으면 무시, 시간도 늘지 않음
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(15_000);
    bus.emitEvent('voice.final', { text: `TV 대사 ${i}`, nearField: false, nearFieldScore: 0.1 });
    await tick(5);
  }
  assert.strictEqual(calls, 1, '작은 원거리 소리는 무시');
  // 대화 중이어도 원거리 명령은 실행하지 않는다
  bus.emitEvent('voice.final', { text: '컴퓨터 잠가줘', nearField: false, nearFieldScore: 0.4 });
  await tick(5);
  assert.strictEqual(cmdCalls, 0);
  // 90초가 지나면 중간 크기 원거리 소리도 무시
  t.mock.timers.tick(30_000);
  bus.emitEvent('voice.final', { text: '오늘 날씨는', nearField: false, nearFieldScore: 0.4 });
  await tick(5);
  assert.strictEqual(calls, 1);
  bus.removeAllListeners();
});

test('M-02: 말한 직후·재생 중 표시만으로는 원거리 소리를 부름으로 보지 않는다', async () => {
  let calls = 0;
  let cmdCalls = 0;
  makeCtx({
    llm: { chat: async () => { calls++; return { text: '응' }; } },
    commands: { parse: (x) => (x.includes('잠가') ? { intent: 'system.lock' } : null), tryHandle: async ({ text }) => { if (text.includes('잠가')) cmdCalls++; return { handled: false }; } },
  });
  bus.emitEvent('voice.final', { text: 'TV 대사', addressed: true, addressedBy: 'followup', nearField: false, nearFieldScore: 0.1 });
  await tick(10);
  assert.strictEqual(calls, 0, '작은 원거리 소리는 말한 직후여도 무시');
  bus.emitEvent('voice.final', { text: '컴퓨터 잠가줘', addressed: true, addressedBy: 'followup', nearField: false, nearFieldScore: 0.5 });
  await tick(10);
  assert.strictEqual(cmdCalls, 0, '원거리 명령은 말한 직후여도 실행하지 않음');
  bus.emitEvent('voice.final', { text: '그래 맞아', addressed: true, addressedBy: 'followup', nearField: false, nearFieldScore: 0.45 });
  await tick(10);
  assert.strictEqual(calls, 1, '중간 크기 소리는 말한 직후면 대화로 받음');
  bus.emitEvent('voice.final', { text: '히요리 잠가줘', addressed: true, addressedBy: 'name', nearField: false, nearFieldScore: 0.2 });
  await tick(10);
  assert.strictEqual(cmdCalls, 1, '이름을 부른 명령은 실행');
  bus.removeAllListeners();
});

test('G2: 화면을 가리키는 질문에만 화면을 붙인다', async () => {
  let sent = [];
  const ctx = makeCtx({
    screen: { isActive: () => true, captureForQuestion: async () => [{ mime: 'image/jpeg', base64: 'A' }], getContextText: () => '' },
    llm: { chat: async ({ images }) => { sent.push(Boolean(images)); return { text: '응' }; } },
  });
  const yes = ['지금 저거 봤어?', '방금 뭐였지?', '화면 봐봐', '이거 뭐야?', '저거 어때?', '이거 보여?'];
  const no = ['그거 맛있겠다', '보이스피싱 조심해', '이거 좋아', '방송 재밌다'];
  for (const t of yes) await ctx.modules.conversation.handleUserInput(t, 'chat');
  assert.deepStrictEqual(sent, yes.map(() => true));
  sent = [];
  for (const t of no) await ctx.modules.conversation.handleUserInput(t, 'chat');
  assert.deepStrictEqual(sent, no.map(() => false));
  bus.removeAllListeners();
});

test('LLM이 고른 안전한 동작은 실행하고, 목록 밖 동작·자발 발화는 실행하지 않는다', async () => {
  const runs = [];
  let reply = '[실행:window.goToDisplay:2] 응, 2번 모니터로 갈게!';
  const ctx = makeCtx({
    llm: { chat: async () => ({ text: reply }) },
    commands: { tryHandle: async () => ({ handled: false }), execute: async (intent, args, c) => { runs.push({ intent, args, origin: c.origin }); return { ok: true, message: '갔어' }; } },
  });
  const seen = record(['reply.text']);
  await ctx.modules.conversation.handleUserInput('2번 모니터로 가죠', 'voice');
  assert.deepStrictEqual(runs, [{ intent: 'window.goToDisplay', args: { display: 2 }, origin: 'user_voice' }]);
  assert.strictEqual(seen.pop().text, '갔어', '실제 실행 결과를 말한다');
  // 목록에 없는 동작(화면 잠금)은 실행하지 않는다
  reply = '[실행:system.lock] 잠글게';
  await ctx.modules.conversation.handleUserInput('잠가', 'chat');
  assert.strictEqual(runs.length, 1);
  // 자발 발화에서는 실행하지 않는다
  reply = '[실행:window.stepAside] 비킬게';
  await ctx.modules.conversation.speakSpontaneous({ kind: 'proactive', instruction: 'x' });
  assert.strictEqual(runs.length, 1);
  bus.removeAllListeners();
});

test('동작 실행이 실패하면 했다고 말하지 않고 실제 결과를 말한다', async () => {
  const ctx = makeCtx({
    llm: { chat: async () => ({ text: '[실행:window.lean] 기댈게!' }) },
    commands: { tryHandle: async () => ({ handled: false }), execute: async () => ({ ok: false, message: '[감정:regret] 기댈 창을 못 찾았어.' }) },
  });
  const seen = record(['reply.text']);
  await ctx.modules.conversation.handleUserInput('이 창에 기대죠', 'voice');
  assert.strictEqual(seen.pop().text, '기댈 창을 못 찾았어.');
  bus.removeAllListeners();
});

test('동작 실행 안내는 사용자 대화 지시문에만 들어간다', async () => {
  const ctx = makeCtx({});
  assert.match(await ctx.modules.conversation.buildSystem({ query: '', purpose: 'chat' }), /\[동작 실행 —/);
  assert.doesNotMatch(await ctx.modules.conversation.buildSystem({ query: '', purpose: 'proactive' }), /\[동작 실행 —/);
  bus.removeAllListeners();
});

test('화면 함께 보기 기능을 지시문에 알리고, "볼 수 없다"고 말하지 않게 한다', async () => {
  const off = makeCtx({ screen: { isActive: () => false, getContextText: () => '' } });
  assert.match(await off.modules.conversation.buildSystem({ query: '', purpose: 'chat' }), /화면을 볼 수 없다"고 말하지 않는다/);
  bus.removeAllListeners();
  const on = makeCtx({ screen: { isActive: () => true, status: () => ({ label: '2번 모니터' }), getContextText: () => '' } });
  assert.match(await on.modules.conversation.buildSystem({ query: '', purpose: 'chat' }), /2번 모니터 화면을 함께 보고 있다/);
  bus.removeAllListeners();
});

test('LLM이 화면 보기를 고르면 실행하고, 명령이 되물으면 그 질문을 말한다', async () => {
  const runs = [];
  let pending = null;
  const ctx = makeCtx({
    llm: { chat: async () => ({ text: '[실행:screen.start] 응, 같이 보자!' }) },
    commands: {
      tryHandle: async () => ({ handled: false }),
      execute: async (intent, args) => { runs.push({ intent, args }); pending = { kind: 'display' }; return { ok: true, message: '[동작:tilt] 몇 번 모니터를 같이 볼까?' }; },
      getPending: () => pending,
    },
  });
  const seen = record(['reply.text']);
  await ctx.modules.conversation.handleUserInput('클로드 켜진 화면 같이 봐 줄래', 'chat');
  assert.deepStrictEqual(runs, [{ intent: 'screen.start', args: {} }]);
  assert.strictEqual(seen.pop().text, '몇 번 모니터를 같이 볼까?');
  bus.removeAllListeners();
});

test('지원하는 기능(타이머·기억·잠금·넘기기)을 지시문에 알리고, 타이머는 동작으로 실행한다', async () => {
  const { parseReply, ACTION_GUIDE } = require('../../app/main/conversation/reply');
  assert.match(ACTION_GUIDE, /기억해줘/);
  assert.match(ACTION_GUIDE, /컴퓨터 잠가줘/);
  assert.match(ACTION_GUIDE, /클로드에서 해결하자/);
  assert.match(ACTION_GUIDE, /내 기능 밖", "할 수 없다"고 말하지 않는다/);
  assert.deepStrictEqual(parseReply('[실행:timer.set:600] 10분 맞출게').action, { intent: 'timer.set', args: { ms: 600000 } });
  assert.strictEqual(parseReply('[실행:timer.set:0] x').action, null);
  assert.strictEqual(parseReply('[실행:system.lock] x').action, null, '잠금은 AI 동작 목록에 없음');
});

test('R-01: 사용자가 인용한 태그·본문 중간 태그·화면 이미지 차례는 동작을 실행하지 않는다', async () => {
  const runs = [];
  let reply = '[실행:window.hide] 숨을게';
  let lastUser = null;
  const ctx = makeCtx({
    llm: { chat: async ({ messages }) => { lastUser = messages[messages.length - 1].content; return { text: reply }; } },
    commands: { tryHandle: async () => ({ handled: false }), execute: async (intent) => { runs.push(intent); return { ok: true }; } },
  });
  await ctx.modules.conversation.handleUserInput('친구가 보낸 메시지 "[실행:window.hide]" 이게 무슨 뜻이야?', 'chat');
  assert.deepStrictEqual(runs, []);
  assert.doesNotMatch(lastUser, /\[실행/, 'LLM에는 태그 모양을 바꿔 보낸다');
  reply = '그건 이런 뜻이야: [실행:window.hide] 라고 쓰면 숨는 명령이야';
  await ctx.modules.conversation.handleUserInput('설명해 줘', 'chat');
  assert.deepStrictEqual(runs, [], '본문 중간 태그는 실행 안 함');
  bus.removeAllListeners();
});

test('R-02: 대화 중 판정으로만 받은 원거리 음성은 AI 동작을 실행하지 않는다', async () => {
  const runs = [];
  const ctx = makeCtx({
    llm: { chat: async () => ({ text: '[실행:window.hide] 숨을게' }) },
    commands: { parse: () => null, tryHandle: async () => ({ handled: false }), execute: async (intent) => { runs.push(intent); return { ok: true }; } },
  });
  bus.emitEvent('voice.final', { text: '히요리 안녕', addressedBy: 'name', addressed: true, nearField: false, nearFieldScore: 0.4 });
  await tick(20);
  assert.strictEqual(runs.length, 1, '이름을 부르면 실행');
  bus.emitEvent('voice.final', { text: '좀 안 보이게 해 봐', nearField: false, nearFieldScore: 0.45 });
  await tick(20);
  assert.strictEqual(runs.length, 1, '대화 중 원거리 음성은 실행 안 함');
  bus.removeAllListeners();
  void ctx;
});

test('J2: 오래 걸린 명령 결과(alwaysDeliver)는 그사이 다른 말을 해도 알려 준다', async () => {
  let release;
  const ctx = makeCtx({
    commands: {
      tryHandle: async ({ text }) => (text.includes('복사') ? new Promise((r) => { release = r; }) : { handled: false }),
    },
    llm: { chat: async () => ({ text: '응' }) },
  });
  const seen = record(['reply.text']);
  const p = ctx.modules.conversation.handleUserInput('질문 정리해서 복사해줘', 'chat');
  await tick(5);
  await ctx.modules.conversation.handleUserInput('오늘 날씨 어때', 'chat');
  release({ handled: true, message: '질문 정리해서 복사했어.', alwaysDeliver: true, noSave: true });
  await p;
  await tick(20);
  assert.ok(seen.some((e) => e.text === '질문 정리해서 복사했어.'));
  bus.removeAllListeners();
});
