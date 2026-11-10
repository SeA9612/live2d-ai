'use strict';
// 카테고리 10b 어려운 요청 넘기기 테스트 (실제 앱 실행·클립보드·LLM 호출 없음)
const test = require('node:test');
const assert = require('node:assert');
const { createHandoff, scrubSecrets } = require('../../app/main/handoff');
const { settingsOf } = require('./fakes');

function setup({ installed = [], chatImpl, settings = {} } = {}) {
  const spawned = [];
  const opened = [];
  const clip = [];
  const chats = [];
  const h = createHandoff({
    chat: async (o) => { chats.push(o); return chatImpl ? chatImpl(o) : { text: '정리된 질문입니다.' }; },
    settings: settingsOf(settings),
    clipboard: { writeText: (t) => clip.push(t) },
    shell: { openExternal: async (u) => { opened.push(u); } },
    spawnFn: (file, args, opts) => { spawned.push({ file, args, opts }); return { on() {}, unref() {} }; },
    runFn: async () => ({ code: 0, stdout: installed.join('\r\n'), stderr: '' }),
    platform: 'win32',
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
  assert.strictEqual(r.message, '클로드를 열었어. 질문은 클립보드에 복사해 뒀으니 붙여넣고 보내 줘. 여기서 같이 해결해보자!');
  const w = setup({ installed: [] });
  const r2 = await w.h.run({ target: 'chatgpt', request: 'x' });
  assert.strictEqual(r2.message, 'GPT 앱이 없어서 웹페이지를 열었어. 질문은 클립보드에 복사해 뒀으니 붙여넣고 보내 줘. 여기서 같이 해결해보자!');
});

test('scrubSecrets: 비밀처럼 보이는 문자열 가림', () => {
  const t = scrubSecrets('메일 a.b@c.com 주민 900101-1234567 카드 1234-5678-9012-3456 password: hunter2 토큰 ghp_abcdefghijklmnopqrstuvwxyz12');
  assert.ok(!/a\.b@c\.com|900101|1234-5678|hunter2|ghp_/.test(t), t);
});
