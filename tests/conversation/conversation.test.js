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
  assert.deepStrictEqual(r, { text: '좋아, 같이 하자!', emotion: 'joy', gesture: 'nod' });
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
