'use strict';
// 카테고리 10b 어려운 요청 넘기기 테스트 (실제 앱 실행·클립보드·LLM 호출 없음)
const test = require('node:test');
const assert = require('node:assert');
const { createHandoff, scrubSecrets } = require('../../app/main/handoff');
const { settingsOf } = require('./fakes');

function setup({ installed = [], chatImpl, settings = {}, memory, order } = {}) {
  const spawned = [];
  const opened = [];
  const clip = [];
  const chats = [];
  const h = createHandoff({
    chat: async (o) => { chats.push(o); if (order) order.push('chat-start'); return chatImpl ? chatImpl(o) : { text: '정리된 질문입니다.' }; },
    settings: settingsOf(settings),
    clipboard: { writeText: (t) => { clip.push(t); if (order) order.push('copy'); } },
    shell: { openExternal: async (u) => { opened.push(u); } },
    spawnFn: (file, args, opts) => { spawned.push({ file, args, opts }); if (order) order.push('open'); return { on() {}, unref() {} }; },
    runFn: async () => ({ code: 0, stdout: installed.join('\r\n'), stderr: '' }),
    platform: 'win32',
    getMemory: memory ? () => memory : undefined,
  });
  return { h, spawned, opened, clip, chats };
}

test('open: 설치된 Claude 앱은 explorer.exe shell:AppsFolder 로 실행', async () => {
  const { h, spawned, opened } = setup({ installed: ['Claude_pzs8sxrjxfjjc!Claude'] });
  const r = await h.open('claude');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.via, 'app');
  assert.strictEqual(spawned[0].file, 'explorer.exe');
  assert.deepStrictEqual(spawned[0].args, ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude']);
  assert.strictEqual(opened.length, 0);
  assert.strictEqual(r.message, '클로드를 열었어.');
});

test('open: ChatGPT 는 "ChatGPT"(Codex 패키지) 우선, 없으면 Classic, 둘 다 없으면 웹', async () => {
  let s = setup({ installed: ['OpenAI.Codex_2p2nqsd0c76g0!App', 'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0!ChatGPT'] });
  assert.strictEqual((await s.h.open('chatgpt')).appId, 'OpenAI.Codex_2p2nqsd0c76g0!App');
  s = setup({ installed: ['OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0!ChatGPT'] });
  assert.strictEqual((await s.h.open('chatgpt')).appId, 'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0!ChatGPT');
  s = setup({ installed: [] });
  const r = await s.h.open('chatgpt');
  assert.strictEqual(r.via, 'web');
  assert.deepStrictEqual(s.opened, ['https://chatgpt.com/']);
  assert.strictEqual(s.spawned.length, 0);
});

test('open: 대상 생략 시 llm.handoffTarget, 표는 llm.handoffApps 로 덮어쓰기(이상한 AppID·http 주소는 버림)', async () => {
  const s = setup({
    installed: ['My.App_x!Main'],
    settings: { 'llm.handoffTarget': 'claude', 'llm.handoffApps': { claude: { appIds: ['My.App_x!Main', 'bad id; rm -rf'], url: 'http://insecure' } } },
  });
  const r = await s.h.open();
  assert.strictEqual(r.target, 'claude');
  assert.strictEqual(r.appId, 'My.App_x!Main');
  assert.deepStrictEqual(s.h.targets().claude.appIds, ['My.App_x!Main']);
  assert.strictEqual(s.h.targets().claude.url, null);
});

test('prepare: purpose=handoff 로 질문을 만들고 클립보드에 복사(전송은 하지 않음)', async () => {
  const s = setup({ chatImpl: () => ({ text: '```\n[감정:joy] 파이썬 정렬 질문입니다. 연락처 010-1234-5678, 키 sk-ant-abcdefghijklmnopqrstuv\n```' }) });
  const r = await s.h.prepare({ request: '이 코드 고쳐줘', recentTurns: [{ role: 'user', text: '정렬이 안 돼' }, { role: 'assistant', content: '어떤 언어야?' }] });
  assert.strictEqual(s.chats[0].purpose, 'handoff');
  assert.match(s.chats[0].messages[0].content, /사용자: 정렬이 안 돼\n캐릭터: 어떤 언어야\?/);
  assert.strictEqual(r.copied, true);
  assert.strictEqual(s.clip[0], r.text);
  assert.ok(!r.text.includes('010-1234-5678'));
  assert.ok(!r.text.includes('sk-ant-'));
  assert.ok(!r.text.includes('[감정'));
  assert.ok(!r.text.startsWith('```'));
  assert.strictEqual(s.spawned.length, 0, 'prepare 는 앱을 열지 않음');
});

test('prepare: LLM 을 못 쓰면(한도 등) 요청 원문으로 만들어 복사', async () => {
  const s = setup({ chatImpl: () => { throw Object.assign(new Error('limit'), { kind: 'rate_limited' }); } });
  const r = await s.h.prepare({ request: '보고서 목차 짜줘', recentTurns: [] });
  assert.strictEqual(r.composedBy, 'fallback');
  assert.match(r.text, /보고서 목차 짜줘/);
  assert.strictEqual(r.error.kind, 'rate_limited');
  assert.strictEqual(s.clip.length, 1);
});

test('run: 앱 열기 + 복사 후 안내 문구', async () => {
  const s = setup({ installed: ['Claude_pzs8sxrjxfjjc!Claude'] });
  const r = await s.h.run({ target: 'claude', request: '긴 코드 리뷰' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.message, '클로드를 열었어. 질문 정리해서 복사했어, 붙여넣고 보내 줘. 여기서 같이 해결해보자!');
  const w = setup({ installed: [] });
  const r2 = await w.h.run({ target: 'chatgpt', request: 'x' });
  assert.strictEqual(r2.message, 'GPT 앱이 없어서 웹페이지를 열었어. 질문 정리해서 복사했어, 붙여넣고 보내 줘. 여기서 같이 해결해보자!');
});

test('scrubSecrets: 비밀처럼 보이는 문자열 가림', () => {
  const t = scrubSecrets('메일 a.b@c.com 주민 900101-1234567 카드 1234-5678-9012-3456 password: hunter2 토큰 ghp_abcdefghijklmnopqrstuvwxyz12');
  assert.ok(!/a\.b@c\.com|900101|1234-5678|hunter2|ghp_/.test(t), t);
});

// ───────── F6 · F7 재검증 수정 ─────────
test('F7: 비밀·개인 식별 정보는 질문 정리 LLM 에 보내기 전에 가린다', async () => {
  const s = setup();
  await s.h.prepare({
    request: '이 키 sk-ant-api03-abcdefghijklmnopqrstuvwx 로 호출하는 코드 고쳐줘. 비밀번호는 hunter2, 메일 me@example.com, 010-9876-5432, 서울특별시 강남구 테헤란로 123 101동 202호, 카드 1234 5678 9012 3456',
    recentTurns: [{ role: 'user', text: 'token=ghp_abcdefghijklmnopqrstuvwxyz1234 이것도 써' }],
  });
  const sent = s.chats[0].messages[0].content;
  for (const raw of ['sk-ant-api03', 'hunter2', 'me@example.com', '9876-5432', '테헤란로 123', '202호', '9012', 'ghp_']) {
    assert.ok(!sent.includes(raw), `LLM 에 원문이 갔음: ${raw}\n${sent}`);
  }
  assert.match(sent, /코드 고쳐줘/);
});

test('F7: 최근 대화는 memory.getContext(잊은 기억 걸러짐)에서 가져오고, 호출자가 준 원문은 쓰지 않는다', async () => {
  const memCalls = [];
  const memory = { getContext: async (o) => { memCalls.push(o); return { recentTurns: [{ role: 'user', text: '걸러진 대화' }] }; } };
  const s = setup({ memory });
  await s.h.prepare({ request: 'x', recentTurns: [{ role: 'user', text: '잊어 달라고 한 내용' }] });
  const sent = s.chats[0].messages[0].content;
  assert.strictEqual(memCalls.length, 1);
  assert.match(sent, /걸러진 대화/);
  assert.ok(!sent.includes('잊어 달라고 한 내용'));
});

test('F6: 앱을 먼저 열고(질문 정리 완료를 기다리지 않음) onOpened 로 바로 알린 뒤, 준비되면 복사', async () => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = setup({ installed: ['Claude_pzs8sxrjxfjjc!Claude'], order, chatImpl: async () => { await gate; order.push('chat-done'); return { text: '정리된 질문' }; } });
  const interim = [];
  const p = s.h.run({ target: 'claude', request: '긴 코드 리뷰', onOpened: (i) => { interim.push(i.message); order.push('onOpened'); } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(order.includes('open') && order.includes('onOpened'), `정리 전에 열려야 함: ${order}`);
  assert.ok(!order.includes('copy'));
  assert.deepStrictEqual(interim, ['클로드를 열었어. 질문 정리해서 복사할게, 잠깐만!']);
  release();
  const r = await p;
  assert.ok(order.indexOf('open') < order.indexOf('chat-done') && order.indexOf('chat-done') < order.indexOf('copy'), String(order));
  assert.strictEqual(r.copied, true);
  assert.match(r.message, /복사했어, 붙여넣고 보내 줘/);
});

test('F6: 질문 정리가 실패해도(복사 실패) 앱은 열린 채로 이유를 알려 준다', async () => {
  const spawned = [];
  const h = createHandoff({
    chat: async () => { throw Object.assign(new Error('limit'), { kind: 'rate_limited' }); },
    settings: settingsOf({}),
    clipboard: { writeText: () => { throw new Error('clipboard busy'); } },
    shell: { openExternal: async () => {} },
    spawnFn: (file, args) => { spawned.push({ file, args }); return { on() {}, unref() {} }; },
    runFn: async () => ({ code: 0, stdout: 'Claude_pzs8sxrjxfjjc!Claude', stderr: '' }),
    platform: 'win32',
  });
  const r = await h.run({ target: 'claude', request: 'x' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(spawned.length, 1);
  assert.strictEqual(r.copied, false);
  assert.strictEqual(r.message, '클로드는 열어 뒀어. 그런데 질문을 정리하지 못했어(구독 사용 한도에 닿았어). 물어볼 내용을 직접 적어 줘. 여기서 같이 해결해보자!');
});

test('prepare: 복사 실패면 ok:false (명령 팀의 pr.ok 확인과 맞춤)', async () => {
  const h = createHandoff({ chat: async () => ({ text: 'q' }), settings: settingsOf({}), clipboard: null, platform: 'win32', runFn: async () => ({ stdout: '' }) });
  const r = await h.prepare({ request: 'x' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.copied, false);
});

test('scrubSecrets: 주소·유선전화·Bearer·긴 토큰·"키:" 형식', () => {
  const t = scrubSecrets('경기도 성남시 분당구 정자동 178-1 / 02-123-4567 / Bearer abcdefghijklmnop123 / ABCD1234efgh5678ijkl9012mnop3456qr / api_key: zz9');
  assert.ok(!/정자동|4567|Bearer abc|ABCD1234|zz9/.test(t), t);
});

test('prepare: 모델이 앞에 붙인 설명 줄은 떼고 질문 본문만 복사', async () => {
  for (const pre of ['순수하게 다른 AI에게 붙여넣을 질문 본문만 출력한다.', '다음은 정리한 질문입니다:', '아래는 붙여넣을 질문이에요']) {
    const s = setup({ chatImpl: () => ({ text: `${pre}\n\n회사 서버에 요청할 때 401 에러가 납니다.\n원인을 알려 주세요.` }) });
    const r = await s.h.prepare({ request: 'x' });
    assert.strictEqual(r.text, '회사 서버에 요청할 때 401 에러가 납니다.\n원인을 알려 주세요.', pre);
  }
  const s2 = setup({ chatImpl: () => ({ text: '파이썬에서 CSV 두 개를 합치는 방법을 알려 주세요.' }) });
  assert.strictEqual((await s2.h.prepare({ request: 'x' })).text, '파이썬에서 CSV 두 개를 합치는 방법을 알려 주세요.', '한 줄짜리 본문은 그대로');
});

test('scrubSecrets(R-04): 주제 단어는 그대로, 실제 값만 가린다', () => {
  const keep = ['암호화폐 공부하고 싶어', '비밀번호를 잊어버렸어', '비밀번호는 어떻게 바꿔?', '키: 180cm', '커밋 3f786850e387550fdab836ed7e6dc881de23001b 되돌리기',
    '토큰화가 뭐야', 'API 키 발급 방법', '서울시 강남구 역삼동 맛집', '파이썬으로 2 가지 방법'];
  for (const s of keep) assert.strictEqual(scrubSecrets(s), s, s);
  const mask = [['비밀번호: hunter2', 'hunter2'], ['password=hunter2', 'hunter2'], ['비밀번호는 qwer1234', 'qwer1234'], ['API 키: sk-abc', 'sk-abc'],
    ['token=3f786850e387550fdab836ed7e6dc881de23001b', '3f786850'], ['서울특별시 강남구 테헤란로 123', '테헤란로 123'], ['010-1234-5678', '5678'], ['me@ex.com', 'me@ex.com'],
    ['AbCd1234EfGh5678IjKl9012MnOp3456Qr', 'AbCd1234']];
  for (const [s, raw] of mask) assert.ok(!scrubSecrets(s).includes(raw), `${s} → ${scrubSecrets(s)}`);
});
