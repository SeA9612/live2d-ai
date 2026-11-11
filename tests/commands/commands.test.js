'use strict';
// 카테고리 11 실행 검사: 출처 규칙, 마이크, 다른 팀 기능 없음 대비, 타이머, 잠금 실행기 주입, 되묻기.
// 실제 화면 잠금·LLM 호출·창 이동은 하지 않는다(모두 가짜 객체).
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const commands = require('../../app/main/commands');

function makeBus() {
  const b = new EventEmitter();
  b.events = [];
  b.emitEvent = (type, payload = {}) => { const ev = { type, ts: 0, ...payload }; b.events.push(ev); b.emit(type, ev); return ev; };
  b.of = (type) => b.events.filter((e) => e.type === type);
  return b;
}

function makeSettings(init = {}) {
  const v = { 'mic.enabled': true, 'voice.outputEnabled': true, 'voice.volume': 0.8, focusMode: false, 'window.roam': false, 'window.scale': 1, 'window.hidden': false, 'screen.displayId': null, 'character.name': '히요리', 'llm.handoffTarget': 'chatgpt', 'mic.shortcut': 'Ctrl+Alt+M', ...init };
  return { get: (k) => v[k], set: (k, x) => { v[k] = x; return true; }, values: v };
}

// 가짜 시계·타이머
function makeClock(start = new Date(2026, 10, 11, 15, 25, 0).getTime()) {
  let t = start;
  const q = [];
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const h = { fn, at: t + ms, done: false }; q.push(h); return h; },
    clearTimeout: (h) => { if (h) h.done = true; },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = q.filter((h) => !h.done && h.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        t = next.at; next.done = true; next.fn();
      }
      t = end;
    },
  };
}

const DISPLAYS = [
  { id: 11, primary: false, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
  { id: 22, primary: true, workArea: { x: 0, y: 0, width: 2560, height: 1392 } },
];

function makeWindowMod({ displays = DISPLAYS, windows = [], bounds = { x: 1000, y: 600, width: 400, height: 700 }, curDisplay = null } = {}) {
  const calls = [];
  const rec = (name) => (...a) => { calls.push([name, ...a]); return Promise.resolve({ ok: true, message: '' }); };
  return {
    calls,
    placement: {
      stepAside: rec('stepAside'), moveTo: rec('moveTo'), goToDisplay: rec('goToDisplay'),
      startRoam: (...a) => { calls.push(['startRoam', ...a]); return { ok: true }; },
      stopRoam: (...a) => { calls.push(['stopRoam', ...a]); return { ok: true }; },
      hide: (...a) => { calls.push(['hide', ...a]); return { ok: true }; },
      show: (...a) => { calls.push(['show', ...a]); return { ok: true }; },
      setScale: (...a) => { calls.push(['setScale', ...a]); return { ok: true }; },
      sitOn: rec('sitOn'), leanOn: rec('leanOn'),
    },
    tracker: { listWindows: () => windows.map((w, z) => ({ z, minimized: false, ...w })) },
    getDisplays: () => displays,
    state: () => ({ bounds, displayId: curDisplay }),
  };
}

function setup({ modules = {}, settingsInit, deps = {}, uiListener = true } = {}) {
  const bus = makeBus();
  const settings = makeSettings(settingsInit);
  const clock = makeClock();
  const lockCalls = [];
  const ctx = { bus, settings, modules };
  if (uiListener) bus.on('ui.openSettings', () => {});
  const api = commands.init(ctx, {
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    lockExecutor: async () => { lockCalls.push(Date.now()); return true; },
    ...deps,
  });
  const say = (text, origin = 'user_chat') => api.tryHandle({ text, origin, turnId: 1 });
  return { bus, settings, clock, api, ctx, lockCalls, say };
}

// ───── 출처 규칙 ─────
test('사용자 직접 입력이 아닌 출처는 실행하지 않는다', async () => {
  const s = setup();
  for (const origin of ['screen', 'document', 'assistant', 'character', 'proactive', 'ui', undefined]) {
    const r = await s.api.tryHandle({ text: '컴퓨터 잠가줘', origin, turnId: 1 });
    assert.equal(r.handled, false, String(origin));
    assert.equal(r.refused, true);
  }
  assert.equal(s.lockCalls.length, 0);
});

test('마이크가 꺼져 있으면 음성 명령은 처리만 하고 실행하지 않는다', async () => {
  const s = setup({ settingsInit: { 'mic.enabled': false } });
  const r = await s.say('컴퓨터 잠가줘', 'user_voice');
  assert.equal(r.handled, true);
  assert.equal(r.message, undefined);
  assert.equal(s.lockCalls.length, 0);
  // 채팅은 마이크와 무관하게 동작
  const r2 = await s.say('컴퓨터 잠가줘', 'user_chat');
  assert.equal(r2.handled, true);
  assert.equal(s.lockCalls.length, 1);
});

test('일반 대화는 handled:false (LLM으로)', async () => {
  const s = setup();
  for (const t of ['내 친구가 컴퓨터 잠가 달래', '타이머 맞추는 법 알려줘', '오늘 날씨 어때?']) {
    assert.equal((await s.say(t)).handled, false, t);
  }
  assert.equal(s.lockCalls.length, 0);
});

// ───── 잠금 ─────
test('컴퓨터 잠가줘 → 주입한 실행기 호출', async () => {
  const s = setup();
  const r = await s.say('컴퓨터 잠가줘', 'user_voice');
  assert.equal(r.handled, true);
  assert.equal(s.lockCalls.length, 1);
  assert.match(r.message, /잠글게/);
});

test('잠금 기본 명령은 rundll32 LockWorkStation', () => {
  assert.deepEqual(commands.LOCK_COMMAND, { file: 'rundll32.exe', args: ['user32.dll,LockWorkStation'] });
});

test('대상 없는 "잠가줘"는 확인 후 실행, "아니"면 취소', async () => {
  const s = setup();
  let r = await s.say('잠가줘');
  assert.equal(r.needConfirm, true);
  assert.equal(s.lockCalls.length, 0);
  r = await s.say('응');
  assert.equal(s.lockCalls.length, 1);
  r = await s.say('잠가줘');
  r = await s.say('아니');
  assert.match(r.message, /안 잠글게/);
  assert.equal(s.lockCalls.length, 1);
});

test('잠금 확인은 60초가 지나면 무효', async () => {
  const s = setup();
  await s.say('잠가줘');
  s.clock.advance(61_000);
  const r = await s.say('응');
  assert.equal(r.handled, false);
  assert.equal(s.lockCalls.length, 0);
});

test('잠금 실행 실패는 솔직하게 알린다', async () => {
  const s = setup({ deps: { lockExecutor: async () => { throw new Error('거부됨'); } } });
  const r = await s.say('컴퓨터 잠가줘');
  assert.equal(r.ok, false);
  assert.match(r.message, /잠그지 못했어/);
});

// ───── 다른 팀 기능 없음 대비 ─────
test('다른 팀 모듈이 없으면 준비 안 됨으로 답한다(실행한 척 금지)', async () => {
  const s = setup({ uiListener: false });
  const cases = ['비켜봐', '오른쪽 아래로 가줘', '2번 모니터로 가줘', '앉아 있어', '이 창에 기대줘', '조금 작아져', '잠깐 숨어줘',
    '화면 같이 보자', '화면 그만 봐', '이건 기억해줘', '이건 잊어줘', '클로드 열어줘', 'GPT에서 해결하자', '질문 정리해서 복사해줘',
    '설정 열어줘', '기억 목록 보여줘', '거기 있어', '돌아다녀도 돼'];
  for (const t of cases) {
    const r = await s.say(t);
    assert.equal(r.handled, true, t);
    assert.equal(r.ok, false, t);
    assert.match(r.message, /아직 준비되지 않았어/, t);
  }
  assert.equal(s.bus.of('ui.openSettings').length, 0);
});

test('placement에 메서드가 빠져 있어도 설정값으로 대체하거나 준비 안 됨', async () => {
  const s = setup({ modules: { window: { getDisplays: () => DISPLAYS } } });
  assert.match((await s.say('거기 있어')).message, /가만히/);
  assert.equal(s.settings.values['window.roam'], false);
  assert.match((await s.say('돌아다녀도 돼')).message, /돌아다닐게/);
  assert.equal(s.settings.values['window.roam'], true);
  await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 1.15);
  await s.say('잠깐 숨어줘');
  assert.equal(s.settings.values['window.hidden'], true);
  await s.say('다시 나와', 'user_voice');
  assert.equal(s.settings.values['window.hidden'], false);
  assert.match((await s.say('비켜봐')).message, /아직 준비되지 않았어/);
});

// ───── 창·위치 ─────
test('창 명령은 placement로 전달된다', async () => {
  const w = makeWindowMod();
  const s = setup({ modules: { window: w } });
  await s.say('비켜봐');
  await s.say('오른쪽 아래로 가줘');
  await s.say('2번 모니터 왼쪽 위로 가줘');
  await s.say('2번 모니터로 가줘');
  await s.say('거기 있어');
  await s.say('돌아다녀도 돼');
  await s.say('조금 작아져');
  await s.say('잠깐 숨어줘');
  await s.say('다시 나와');
  assert.deepEqual(w.calls, [
    ['stepAside'],
    ['moveTo', { corner: 'bottom-right' }],
    ['moveTo', { corner: 'top-left', displayIndex: 1 }],
    ['goToDisplay', 1], // 창 팀 API는 0부터 센다
    ['stopRoam'],
    ['startRoam'],
    ['setScale', 0.85],
    ['hide'],
    ['show'],
  ]);
});

test('없는 모니터·모니터 하나뿐', async () => {
  const s = setup({ modules: { window: makeWindowMod() } });
  assert.match((await s.say('3번 모니터로 가줘')).message, /3번 모니터는 없어/);
  const one = setup({ modules: { window: makeWindowMod({ displays: [DISPLAYS[1]] }) } });
  assert.match((await one.say('2번 모니터로 가줘')).message, /하나뿐/);
});

test('다른 모니터로: 2개면 현재 아닌 쪽, 3개 이상이면 되묻고 번호 답을 받는다', async () => {
  const w = makeWindowMod();
  const s = setup({ modules: { window: w } });
  await s.say('다른 모니터로 가줘');
  assert.deepEqual(w.calls.pop(), ['goToDisplay', 0]);
  const three = [...DISPLAYS, { id: 33, primary: false, workArea: { x: 2560, y: 0, width: 1920, height: 1080 } }];
  const w3 = makeWindowMod({ displays: three });
  const s3 = setup({ modules: { window: w3 } });
  const r = await s3.say('다른 모니터로 가줘');
  assert.match(r.message, /몇 번 모니터/);
  await s3.say('3번');
  assert.deepEqual(w3.calls.pop(), ['goToDisplay', 2]);
});

test('"위로 가줘"는 좌우를 되묻는다', async () => {
  const w = makeWindowMod();
  const s = setup({ modules: { window: w } });
  const r = await s.say('위로 가줘');
  assert.match(r.message, /왼쪽이랑 오른쪽/);
  await s.say('오른쪽');
  assert.deepEqual(w.calls.pop(), ['moveTo', { corner: 'top-right' }]);
});

test('크기 조절 한계', async () => {
  const s = setup({ modules: { window: makeWindowMod() }, settingsInit: { 'window.scale': 3 } });
  assert.match((await s.say('크게 해줘')).message, /더 커질 수는 없어/);
  const s2 = setup({ modules: { window: makeWindowMod() }, settingsInit: { 'window.scale': 0.32 } });
  await s2.say('작게 해줘');
  // 0.32*0.85 = 0.272 → 0.3으로 고정
  assert.equal(s2.ctx.modules.window.calls.pop()[1], 0.3);
});

test('앉기: 캐릭터 아래 창 위에 앉는다, 창이 없으면 솔직히 말한다', async () => {
  const windows = [
    { hwnd: 5, title: '먼 창', rect: { x: 3000, y: 100, width: 500, height: 400 } },
    { hwnd: 7, title: '메모장', rect: { x: 900, y: 300, width: 800, height: 600 } },
  ];
  const w = makeWindowMod({ windows });
  const s = setup({ modules: { window: w } });
  const r = await s.say('앉아 있어');
  assert.deepEqual(w.calls.pop(), ['sitOn', 7]);
  assert.match(r.message, /메모장/);
  const empty = setup({ modules: { window: makeWindowMod({ windows: [] }) } });
  assert.match((await empty.say('앉아 있어')).message, /앉을 수 있는 창이 안 보여/);
});

test('캐릭터가 방금 질문했으면 "앉아 있어"는 대답으로 본다', async () => {
  const w = makeWindowMod({ windows: [{ hwnd: 7, title: '메모장', rect: { x: 900, y: 300, width: 800, height: 600 } }] });
  const s = setup({ modules: { window: w } });
  s.bus.emitEvent('chat.message', { role: 'assistant', text: '지금 뭐 하고 있어?', kind: 'reply' });
  assert.equal((await s.say('앉아 있어')).handled, false);
  s.clock.advance(120_000);
  assert.equal((await s.say('앉아 있어')).handled, true);
});

test('기대기: 옆 창 하나 → 기대기, 둘 이상 → 제목 질문 → 후속 답으로 기대기', async () => {
  const bounds = { x: 1000, y: 600, width: 400, height: 700 }; // 가운데 x=1200
  const one = makeWindowMod({ bounds, windows: [
    { hwnd: 1, title: '크롬 - 검색', rect: { x: 1300, y: 200, width: 900, height: 900 } },
    { hwnd: 2, title: '멀리 있는 창', rect: { x: 3000, y: 200, width: 500, height: 500 } },
  ] });
  const s1 = setup({ modules: { window: one } });
  await s1.say('이 창에 기대줘');
  assert.deepEqual(one.calls.pop(), ['leanOn', 1]);

  const two = makeWindowMod({ bounds, windows: [
    { hwnd: 3, title: '메모장', rect: { x: 1250, y: 200, width: 600, height: 900 } },
    { hwnd: 4, title: '탐색기', rect: { x: 300, y: 200, width: 950, height: 900 } },
  ] });
  const s2 = setup({ modules: { window: two } });
  const r = await s2.say('이 창에 기대줘');
  assert.match(r.message, /어느 창에 기댈까/);
  assert.equal(two.calls.length, 0);
  await s2.say('탐색기');
  assert.deepEqual(two.calls.pop(), ['leanOn', 4]);
});

test('기대기: 옆 창이 없고 근처에 기댈 창도 없으면 데려다 달라고 함(2회차 R2-2), 제목 지정·없는 제목', async () => {
  const w = makeWindowMod({ windows: [
    { hwnd: 9, title: 'Visual Studio Code', rect: { x: 3000, y: 0, width: 800, height: 600 } },
    { hwnd: 8, title: '카카오톡', rect: { x: 4000, y: 0, width: 400, height: 600 } },
  ] });
  const s = setup({ modules: { window: w } });
  assert.equal((await s.say('여기 기대')).message, '[감정:regret] 기댈 창이 근처에 없어. 기댈 창 옆으로 데려다 줄래?');
  assert.equal(w.calls.length, 0);
  await s.say('카카오톡 창에 기대줘');
  assert.deepEqual(w.calls.pop(), ['leanOn', 8]);
  assert.match((await s.say('엑셀 창에 기대줘')).message, /못 찾았어/);
  const none = setup({ modules: { window: makeWindowMod({ windows: [] }) } });
  assert.match((await none.say('이 창에 기대줘')).message, /기댈 창이 안 보여/);
});

test('되묻기 중 다른 명령이 오면 그 명령을 처리한다', async () => {
  const w = makeWindowMod();
  const s = setup({ modules: { window: w } });
  await s.say('위로 가줘');
  const r = await s.say('지금 몇 시야');
  assert.match(r.message, /오후 3시 25분/);
  assert.equal(s.api.getPending(), null);
});

// ───── 설정 ─────
test('집중 모드·목소리·음량·마이크', async () => {
  const s = setup();
  await s.say('집중 모드 켜줘');
  assert.equal(s.settings.values.focusMode, true);
  await s.say('집중 끝났어');
  assert.equal(s.settings.values.focusMode, false);
  await s.say('목소리 꺼줘');
  assert.equal(s.settings.values['voice.outputEnabled'], false);
  await s.say('목소리 켜줘');
  assert.equal(s.settings.values['voice.outputEnabled'], true);
  await s.say('조금 조용히 말해줘');
  assert.equal(s.settings.values['voice.volume'], 0.56);
  await s.say('크게 말해줘');
  assert.equal(s.settings.values['voice.volume'], 0.73);
  s.settings.values['voice.volume'] = 0.12;
  await s.say('조용히 말해줘');
  assert.equal(s.settings.values['voice.volume'], 0.1);
  assert.match((await s.say('조용히 말해줘')).message, /가장 작은/);
  s.settings.values['voice.volume'] = 0.9;
  await s.say('소리 키워줘');
  assert.equal(s.settings.values['voice.volume'], 1);
  await s.say('마이크 꺼줘', 'user_voice');
  assert.equal(s.settings.values['mic.enabled'], false);
  // 꺼진 뒤 음성 "마이크 켜줘"는 무시, 채팅은 가능
  await s.say('마이크 켜줘', 'user_voice');
  assert.equal(s.settings.values['mic.enabled'], false);
  await s.say('마이크 켜줘', 'user_chat');
  assert.equal(s.settings.values['mic.enabled'], true);
});

// ───── 화면 ─────
test('화면 같이 보기: 모니터 여러 개면 묻고, 번호 지정 시 해당 displayId', async () => {
  const calls = [];
  const screen = { start: async (o) => { calls.push(['start', o]); return { ok: true }; }, stop: async () => { calls.push(['stop']); } };
  const s = setup({ modules: { window: makeWindowMod(), screen } });
  const r = await s.say('화면 같이 보자');
  assert.match(r.message, /몇 번 모니터/);
  assert.equal(calls.length, 0);
  await s.say('2번');
  assert.deepEqual(calls.pop(), ['start', { displayId: 22 }]);
  await s.say('1번 모니터 같이 보자');
  assert.deepEqual(calls.pop(), ['start', { displayId: 11 }]);
  await s.say('화면 그만 봐');
  assert.deepEqual(calls.pop(), ['stop']);
  // 저장된 모니터가 있으면 묻지 않음
  const s2 = setup({ modules: { window: makeWindowMod(), screen }, settingsInit: { 'screen.displayId': 11 } });
  await s2.say('화면 같이 보자');
  assert.deepEqual(calls.pop(), ['start', { displayId: 11 }]);
  assert.match((await s2.say('5번 모니터 같이 보자')).message, /5번 모니터는 없어/);
});

test('화면 시작 실패는 그대로 알린다', async () => {
  const screen = { start: async () => ({ ok: false, message: '화면 캡처 권한이 없어요' }), stop: () => {} };
  const s = setup({ modules: { window: makeWindowMod({ displays: [DISPLAYS[1]] }), screen } });
  const r = await s.say('화면 같이 보자');
  assert.equal(r.ok, false);
  assert.match(r.message, /권한이 없어요/);
});

// ───── 기억 ─────
test('기억해줘: 저장한 내용을 그대로 알려 준다, 지시어만 있으면 직전 말', async () => {
  const saved = [];
  const memory = {
    remember: (t) => { saved.push(t); return { id: 'k1', text: t, saved: true }; },
    forget: (q) => ({ deleted: q.includes('전화') ? [{ text: '내 전화번호는 010-0000-0000' }] : [] }),
  };
  const s = setup({ modules: { memory } });
  let r = await s.say('내 생일은 3월 2일이야 기억해줘');
  assert.equal(saved.pop(), '내 생일은 3월 2일이야');
  assert.match(r.message, /이렇게 기억했어: "내 생일은 3월 2일이야" 틀렸으면 고쳐 줘/);
  await s.say('나 다음 주에 이사 가'); // 일반 대화(LLM으로)
  r = await s.say('이건 기억해줘');
  assert.equal(saved.pop(), '나 다음 주에 이사 가');
  r = await s.say('내 전화번호는 잊어줘');
  assert.match(r.message, /잊었어: "내 전화번호는 010-0000-0000"/);
  r = await s.say('취미는 잊어줘');
  assert.match(r.message, /따로 기억해 둔 건 없었어/);
});

test('기억해줘: 내용이 없으면 되묻고, 저장 실패는 알린다', async () => {
  const memory = { remember: (t) => ({ text: t, saved: false }), forget: () => ({ deleted: [] }) };
  const s = setup({ modules: { memory } });
  assert.match((await s.say('이건 기억해줘')).message, /뭘 기억할지/);
  await s.say('나는 고양이를 좋아해');
  assert.match((await s.say('이거 기억해줘')).message, /파일에 저장하지 못해서/);
});

test('기억 목록·설정 열기 → ui.openSettings', async () => {
  const s = setup();
  await s.say('기억 목록 보여줘');
  await s.say('설정 열어줘');
  assert.deepEqual(s.bus.of('ui.openSettings').map((e) => e.page), ['memory', 'general']);
});

// ───── 시간 ─────
test('지금 몇 시야 / 오늘 며칠이야 (LLM 없이)', async () => {
  const s = setup();
  assert.equal((await s.say('지금 몇 시야')).message, '지금은 오후 3시 25분이야.');
  assert.equal((await s.say('오늘 며칠이야')).message, '오늘은 11월 11일 수요일이야.');
  s.clock.advance(35 * 60_000 + 9 * 3_600_000); // 다음 날 01:00
  assert.equal((await s.say('몇 시야')).message, '지금은 오전 1시 정각이야.');
});

// ───── 타이머 ─────
test('타이머: 설정 → 시간이 되면 알림·손 흔들기·말하기', async () => {
  const delivered = [];
  const conversation = { deliverSystemReply: (t) => delivered.push(t), isBusy: () => false };
  const s = setup({ modules: { conversation } });
  const r = await s.say('10분 타이머 맞춰줘');
  assert.match(r.message, /10분 타이머 맞췄어/);
  s.clock.advance(9 * 60_000);
  assert.equal(s.bus.of('timer.alert').length, 0);
  s.clock.advance(60_000);
  assert.equal(s.bus.of('timer.alert').length, 1);
  assert.equal(s.bus.of('timer.alert')[0].label, '10분');
  assert.deepEqual(s.bus.of('char.motion').map((e) => e.tag), ['wave']);
  assert.deepEqual(delivered, ['[감정:joy] 10분 지났어!']);
});

test('타이머: 이름·여러 개·목록·취소·되묻기', async () => {
  const delivered = [];
  const s = setup({ modules: { conversation: { deliverSystemReply: (t) => delivered.push(t), isBusy: () => false } } });
  await s.say('라면 3분 타이머');
  await s.say('1시간 반 타이머');
  await s.say('30초 타이머');
  let r = await s.say('타이머 얼마나 남았어');
  assert.match(r.message, /30초 타이머는 30초 남았어/);
  assert.match(r.message, /라면 3분 타이머는 3분 남았어/);
  r = await s.say('타이머 취소');
  assert.match(r.message, /어떤 타이머/);
  r = await s.say('라면');
  assert.match(r.message, /라면 3분 타이머 취소했어/);
  r = await s.say('30초 타이머 취소해줘');
  assert.match(r.message, /30초 타이머 취소했어/);
  r = await s.say('타이머 취소'); // 하나만 남음 → 바로 취소
  assert.match(r.message, /1시간 30분 타이머 취소했어/);
  assert.match((await s.say('타이머 취소')).message, /없어/);
  s.clock.advance(3 * 3_600_000);
  assert.equal(delivered.length, 0);
});

test('타이머: 대화 중이면 끝날 때까지(최대 20초) 기다렸다 말한다', async () => {
  const delivered = [];
  let busy = true;
  const s = setup({ modules: { conversation: { deliverSystemReply: (t) => delivered.push(t), isBusy: () => busy } } });
  await s.say('오 분 타이머');
  s.clock.advance(5 * 60_000);
  assert.equal(s.bus.of('timer.alert').length, 1); // 알림 이벤트는 즉시
  assert.equal(delivered.length, 0);
  s.clock.advance(3000);
  busy = false;
  s.clock.advance(1000);
  assert.deepEqual(delivered, ['[감정:joy] 5분 지났어!']);
});

test('타이머: 대화 모듈이 없으면 채팅 메시지로 알린다', async () => {
  const s = setup();
  await s.say('30초 타이머');
  s.clock.advance(30_000);
  assert.equal(s.bus.of('chat.message').at(-1).text, '30초 지났어!');
});

test('타이머: "전부" 취소, 24시간 초과 거절', async () => {
  const s = setup();
  await s.say('10분 타이머');
  await s.say('20분 타이머');
  await s.say('타이머 취소');
  const r = await s.say('전부');
  assert.match(r.message, /10분, 20분 타이머 취소했어/);
  assert.equal(s.api.timers.size(), 0);
  assert.match((await s.say('25시간 타이머')).message, /24시간까지만/);
});

// ───── LLM 넘기기 ─────
test('클로드 열어줘 / GPT에서 해결하자 / 질문 정리해서 복사해줘 (자동 붙여넣기·전송 없음)', async () => {
  const calls = [];
  const handoff = {
    open: async (t) => { calls.push(['open', t]); return { ok: true }; },
    prepare: async (o) => { calls.push(['prepare', o.request, o.target, o.recentTurns.length]); return { ok: true }; },
  };
  const s = setup({ modules: { llm: { handoff } } });
  await s.say('클로드 열어줘');
  assert.deepEqual(calls.pop(), ['open', 'claude']);
  let r = await s.say('GPT에서 해결하자');
  assert.deepEqual(calls.pop(), ['open', 'chatgpt']); // 질문이 없으면 열기만
  assert.match(r.message, /질문 정리해서 복사해줘/);
  await s.say('엑셀에서 중복된 행을 지우는 매크로를 만들고 싶어');
  s.bus.emitEvent('chat.message', { role: 'assistant', text: '어떤 열 기준이야?', kind: 'reply' });
  r = await s.say('클로드에서 해결하자');
  assert.deepEqual(calls.shift(), ['prepare', '엑셀에서 중복된 행을 지우는 매크로를 만들고 싶어', 'claude', 2]);
  assert.deepEqual(calls.shift(), ['open', 'claude']);
  assert.match(r.message, /클립보드에 복사해 뒀어/);
  assert.match(r.message, /직접 해 줘/);
  r = await s.say('질문 정리해서 복사해줘');
  assert.equal(calls.pop()[2], 'chatgpt');
  assert.match(r.message, /복사했어/);
  assert.equal(Object.keys(handoff).includes('send'), false);
});

test('LLM 열기 실패는 그대로 알린다', async () => {
  const handoff = { open: async () => ({ ok: false, message: '클로드 앱을 찾지 못했어요' }) };
  const s = setup({ modules: { llm: { handoff } } });
  const r = await s.say('클로드 열어줘');
  assert.equal(r.ok, false);
  assert.match(r.message, /찾지 못했어요/);
});

// ───── 말 멈추기 ─────
test('"그만 말해"가 글로 오면 tts.stop만 내고 답하지 않는다', async () => {
  const s = setup();
  const r = await s.say('그만 말해');
  assert.equal(r.handled, true);
  assert.equal(r.message, undefined);
  assert.equal(s.bus.of('tts.stop').length, 1);
});

// ───── command.request ─────
test('command.request: 사용자 출처만 실행하고 command.result를 낸다', async () => {
  const s = setup();
  s.bus.emitEvent('command.request', { id: 'a', name: 'settings.focus', args: { on: true }, origin: 'ui' });
  s.bus.emitEvent('command.request', { id: 'b', name: 'system.lock', args: {}, origin: 'screen' });
  await new Promise((r) => setImmediate(r));
  const res = s.bus.of('command.result');
  assert.equal(res.find((e) => e.id === 'a').ok, true);
  assert.equal(s.settings.values.focusMode, true);
  assert.equal(res.find((e) => e.id === 'b').ok, false);
  assert.equal(s.lockCalls.length, 0);
});

// ───── 1차 검수 F3: 바닥 앉기·전체화면 숨김 중 "다시 나와"·크기 왕복 ─────
test('앉기: 캐릭터 아래 창이 없으면 바닥에 앉는다(sitFloor), 아래 창이 있으면 그 창', async () => {
  const far = [{ hwnd: 5, title: '먼 창', rect: { x: 3000, y: 100, width: 500, height: 400 } }];
  for (const windows of [[], far]) {
    const w = makeWindowMod({ windows });
    w.placement.sitFloor = (...a) => { w.calls.push(['sitFloor', ...a]); return Promise.resolve({ ok: true, message: '' }); };
    const s = setup({ modules: { window: w } });
    const r = await s.say('앉아 있어');
    assert.deepEqual(w.calls.pop(), ['sitFloor']);
    assert.match(r.message, /바닥에 앉을게/);
  }
  const w2 = makeWindowMod({ windows: [{ hwnd: 7, title: '메모장', rect: { x: 900, y: 1265, width: 800, height: 120 } }] });
  w2.placement.sitFloor = () => { throw new Error('부르면 안 됨'); };
  const s2 = setup({ modules: { window: w2 } });
  await s2.say('앉아 있어');
  assert.deepEqual(w2.calls.pop(), ['sitOn', 7]);
});

test('전체화면으로 숨어 있을 때 "다시 나와"는 나왔다고 하지 않는다', async () => {
  const w = makeWindowMod();
  let reasons = ['user', 'fullscreen'];
  w.getHideReasons = () => reasons;
  w.placement.show = () => { reasons = reasons.filter((x) => x !== 'user'); return { ok: true, stillHidden: ['fullscreen'] }; };
  const s = setup({ modules: { window: w } });
  const r = await s.say('다시 나와');
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.message, /나왔어/);
  assert.match(r.message, /전체화면이라 숨어 있어/);
  assert.match(r.message, /전체화면이 끝나면 나올게/);
  assert.match(r.message, /설정에서 바꿀 수 있어/);
  reasons = ['user'];
  assert.match((await s.say('다시 나와')).message, /다시 나왔어/);
  // getHideReasons가 없으면 state().hideReasons를 본다
  const w2 = makeWindowMod();
  w2.state = () => ({ bounds: null, hideReasons: ['fullscreen'] });
  const s2 = setup({ modules: { window: w2 } });
  assert.match((await s2.say('다시 나와')).message, /전체화면이라/);
});

test('크기 왕복: 작아져 → 커져, 커져 → 작아져가 원래 크기로 돌아온다', async () => {
  const w = makeWindowMod();
  const s = setup({ modules: { window: w } });
  w.placement.setScale = (v) => { w.calls.push(['setScale', v]); s.settings.set('window.scale', v); return { ok: true }; };
  await s.say('조금 작아져');
  assert.equal(s.settings.values['window.scale'], 0.85);
  await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 1, '98%가 아니라 100%');
  await s.say('크게 해줘');
  await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 1.32);
  await s.say('조금 작아져');
  await s.say('조금 작아져');
  assert.equal(s.settings.values['window.scale'], 1);
  // 여러 번 작아진 뒤 같은 횟수로 커지면 원래대로
  for (let i = 0; i < 5; i++) await s.say('조금 작아져');
  for (let i = 0; i < 5; i++) await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 1);
  // 한계에서 되돌리기: 0.32 → 0.3 → 0.32
  s.settings.set('window.scale', 0.32);
  await s.say('조금 작아져');
  assert.equal(s.settings.values['window.scale'], 0.3);
  await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 0.32);
  // 다른 경로(Ctrl+휠)로 바뀌면 기록을 버리고 15%씩
  s.settings.set('window.scale', 1.1);
  await s.say('크게 해줘');
  assert.equal(s.settings.values['window.scale'], 1.26);
  for (const v of w.calls.filter((c) => c[0] === 'setScale').map((c) => c[1])) assert.ok(v >= 0.3 && v <= 3);
});

// ───── 2026-11-11 사용자 입회 검증 C절(실제 음성 인식 문장 그대로) ─────
function liveWin({ pose = 'stand', target = null, windows } = {}) {
  const w = makeWindowMod({ windows: windows || [{ hwnd: 7, title: '홈 - 파일 탐색기', rect: { x: 900, y: 1265, width: 800, height: 120 } }] });
  const st = { pose, target, busy: false };
  w.placement.getState = () => ({ ...st });
  w.placement.sitOn = (h) => { w.calls.push(['sitOn', h]); st.pose = 'sit'; st.target = h; return Promise.resolve({ ok: true }); };
  w.placement.sitFloor = () => { w.calls.push(['sitFloor']); st.pose = 'sitFloor'; st.target = null; return Promise.resolve({ ok: true }); };
  return { w, st };
}

test('입회 C: "앉아 있어" → 창 위, 이어서 "지금 거기에 앉아 있어" → 그대로 앉아 있음', async () => {
  const { w } = liveWin();
  const s = setup({ modules: { window: w } });
  const r1 = await s.say('앉아 있어', 'user_voice');
  assert.deepEqual(w.calls.pop(), ['sitOn', 7]);
  assert.match(r1.message, /홈 - 파일 탐색기/);
  const r2 = await s.say('지금 거기에 앉아 있어', 'user_voice');
  assert.equal(r2.handled, true);
  assert.equal(r2.ok, true);
  assert.match(r2.message, /응, 여기 앉아 있을게/);
  assert.equal(w.calls.length, 0, '다시 앉으려 하지 않음');
});

test('입회 C: "바닥으로 내려와" / "내려와" / "거기 바닥에 앉아 있어" → 바닥 앉기', async () => {
  for (const t of ['바닥으로 내려와', '내려와', '바닥에 앉아', '바닥에 앉아 있어', '거기 바닥에 앉아 있어']) {
    const { w } = liveWin({ pose: 'sit', target: 7 });
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls.pop(), ['sitFloor'], t);
    assert.match(r.message, /바닥에 앉/, t);
  }
  // 이미 바닥이면 그대로
  const { w } = liveWin({ pose: 'sitFloor' });
  const s = setup({ modules: { window: w } });
  assert.match((await s.say('바닥에 앉아 있어')).message, /응, 바닥에 앉아 있을게/);
  assert.equal(w.calls.length, 0);
  // 질문은 명령 아님
  assert.equal((await s.say('바닥에 앉아 있어?')).handled, false);
});

test('입회 C: 캐릭터가 방금 물었어도 "거기 바닥에 앉아 있어"(두 번)는 명령', async () => {
  const { w } = liveWin();
  const s = setup({ modules: { window: w } });
  s.bus.emitEvent('chat.message', { role: 'assistant', text: '어디에 있을까?', kind: 'reply' });
  for (let i = 0; i < 2; i++) {
    const r = await s.say('거기 바닥에 앉아 있어', 'user_voice');
    assert.equal(r.handled, true);
    assert.equal(r.ok, true);
  }
  assert.deepEqual(w.calls, [['sitFloor']], '두 번째는 이미 바닥이라 그대로');
  // 자리 말이 없는 "앉아 있어"는 여전히 대답으로 본다
  s.bus.emitEvent('chat.message', { role: 'assistant', text: '지금 뭐 하고 있어?', kind: 'reply' });
  assert.equal((await s.say('앉아 있어')).handled, false);
  // 창 위 앉기 + 자리 말
  const { w: w2 } = liveWin();
  const s2 = setup({ modules: { window: w2 } });
  s2.bus.emitEvent('chat.message', { role: 'assistant', text: '피곤해?', kind: 'reply' });
  assert.equal((await s2.say('여기 앉아 있어')).handled, true);
  assert.deepEqual(w2.calls.pop(), ['sitOn', 7]);
});

test('입회 C: Whisper의 "죠" 어미 — "이 창에 기대죠", "이 창에 기대죠?", "2번 모니터로 가죠"', async () => {
  const w = makeWindowMod({ windows: [{ hwnd: 7, title: '메모장', rect: { x: 900, y: 300, width: 800, height: 600 } }] });
  const s = setup({ modules: { window: w } });
  for (const t of ['이 창에 기대죠', '이 창에 기대죠?']) {
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls.pop(), ['leanOn', 7], t);
  }
  await s.say('2번 모니터로 가죠', 'user_voice');
  assert.deepEqual(w.calls.pop(), ['goToDisplay', 1]);
  for (const [t, intent] of [['오른쪽 아래로 가죠', 'window.moveTo'], ['설정 열어조', 'ui.settings'], ['숨어쥬', 'window.hide'], ['크게 해죠', 'window.scale']]) {
    assert.equal(s.api.parse(t).intent, intent, t);
  }
  // 질문·맞장구는 명령이 되지 않는다
  for (const t of ['앉아 있죠?', '그렇죠?', '맞죠', '좋죠', '바닥에 앉아 있어?']) assert.equal(s.api.parse(t), null, t);
  // 원래 '져'로 끝나는 명령은 그대로
  assert.deepEqual(s.api.parse('조금 작아져').args, { dir: 'down' });
});

// ───── 2026-11-11 사용자 결정: "앉아 있어" 자리 고르기 ─────
// 캐릭터 bounds {x:1000,y:600,400x700} → 발 (1200, 1279). 화면 22 작업 영역 0,0,2560x1392
function seatWin(windows, pose = 'stand') {
  const w = makeWindowMod({ windows });
  const st = { pose, target: null, busy: false };
  w.placement.getState = () => ({ ...st });
  w.placement.sitOn = (h) => { w.calls.push(['sitOn', h]); st.pose = 'sit'; st.target = h; return Promise.resolve({ ok: true }); };
  w.placement.sitFloor = () => { w.calls.push(['sitFloor']); st.pose = 'sitFloor'; return Promise.resolve({ ok: true }); };
  return w;
}
const CLAUDE_MAX = { hwnd: 3, title: 'Claude', maximized: true, rect: { x: 0, y: 0, width: 2560, height: 1392 } };
const BEHIND = { hwnd: 8, title: '홈 - 파일 탐색기', rect: { x: 800, y: 500, width: 900, height: 820 } };

test('앉기(a): 위 가장자리가 발 높이(±40) 근처인 창 → 묻지 않고 바로 앉기', async () => {
  const w = seatWin([{ hwnd: 7, title: '메모장', rect: { x: 900, y: 1250, width: 800, height: 140 } }, CLAUDE_MAX]);
  const s = setup({ modules: { window: w } });
  const r = await s.say('앉아 있어');
  assert.deepEqual(w.calls, [['sitOn', 7]]);
  assert.match(r.message, /메모장/);
});

test('앉기(c): 최대화 창(Claude) 앞 바닥에 서 있으면 묻지 않고 바로 바닥, "앉아잇어" 오타도', async () => {
  for (const t of ['앉아 있어', '앉아잇어', '앉아잇어요']) {
    const w = seatWin([CLAUDE_MAX]);
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls, [['sitFloor']], t);
    assert.match(r.message, /여기 바닥에 앉을게/);
    assert.doesNotMatch(r.message, /앉을 자리가 없어요/);
  }
  // 최대화 표시가 없어도 작업 영역을 꽉 채운 창은 같은 취급
  const w = seatWin([{ ...CLAUDE_MAX, maximized: false }]);
  await setup({ modules: { window: w } }).say('앉아 있어');
  assert.deepEqual(w.calls, [['sitFloor']]);
  // 최소화·가려진 창, 창 없음도 바닥
  const w2 = seatWin([{ ...BEHIND, cloaked: true }, { hwnd: 9, title: 'x', minimized: true, rect: null }]);
  await setup({ modules: { window: w2 } }).say('앉아 있어');
  assert.deepEqual(w2.calls, [['sitFloor']]);
});

test('앉기(b): 앞에 서 있는 앉을 수 있는 창 → 바닥/창 묻기 → 답에 따라', async () => {
  for (const [ans, want] of [['바닥', ['sitFloor']], ['그냥 여기', ['sitFloor']], ['거기', ['sitFloor']], ['창 위에', ['sitOn', 8]], ['위에 올라가', ['sitOn', 8]], ['창 위에 앉아', ['sitOn', 8]], ['바닥에 앉아', ['sitFloor']]]) {
    const w = seatWin([BEHIND, CLAUDE_MAX]);
    const s = setup({ modules: { window: w } });
    const q = await s.say('앉아 있어');
    assert.equal(q.message, '[동작:tilt] 바닥에 앉을까, 이 창("홈 - 파일 탐색기") 위에 앉을까?');
    assert.equal(w.calls.length, 0);
    assert.equal(s.api.getPending().kind, 'sitWhere');
    await s.say(ans);
    assert.deepEqual(w.calls, [want], ans);
    assert.equal(s.api.getPending(), null);
  }
});

test('앉기(b) 되묻기 규칙: 취소, 한 번만 다시 묻기, 다른 명령은 접고 처리, 60초 만료', async () => {
  const mk = () => { const w = seatWin([BEHIND]); return { w, s: setup({ modules: { window: w } }) }; };
  let { w, s } = mk();
  await s.say('앉아 있어');
  assert.match((await s.say('취소')).message, /그대로 있을게/);
  assert.equal(w.calls.length, 0);
  ({ w, s } = mk());
  await s.say('앉아 있어');
  assert.match((await s.say('음 글쎄')).message, /"바닥" 아니면 "창 위"/);
  assert.equal(s.api.getPending().kind, 'sitWhere');
  assert.equal((await s.say('음 글쎄')).handled, false, '두 번째는 접고 일반 대화로');
  assert.equal(s.api.getPending(), null);
  ({ w, s } = mk());
  await s.say('앉아 있어');
  await s.say('조금 작아져');
  assert.deepEqual(w.calls, [['setScale', 0.85]]);
  ({ w, s } = mk());
  await s.say('앉아 있어');
  s.clock.advance(61_000);
  assert.equal((await s.say('바닥')).handled, false);
  assert.equal(w.calls.length, 0);
});

test('앉기(b)는 바닥에 있을 때만 묻는다, 창 위로 못 올라가면 이유 + 바닥', async () => {
  // 이미 창 위에 앉아 있으면 그대로(앞 시험), 걷는 중이면 바로 바닥
  const w = seatWin([BEHIND], 'walk');
  await setup({ modules: { window: w } }).say('앉아 있어');
  assert.deepEqual(w.calls, [['sitFloor']]);
  // 고른 창에 못 앉으면 이유를 말하고 바닥
  const w2 = seatWin([BEHIND]);
  w2.placement.sitOn = (h) => { w2.calls.push(['sitOn', h]); return Promise.resolve({ ok: false, message: '그 창 위에는 앉을 자리가 없어요' }); };
  const s2 = setup({ modules: { window: w2 } });
  await s2.say('앉아 있어');
  const r = await s2.say('창 위');
  assert.deepEqual(w2.calls, [['sitOn', 8], ['sitFloor']]);
  assert.equal(r.ok, true);
  assert.match(r.message, /그 창 위에는 앉을 자리가 없어\. 대신 여기 바닥에 앉을게/);
  // 머리가 화면 위로 너무 잘리는 창(위 가장자리가 화면 맨 위 근처)은 후보가 아니다 → 바로 바닥
  const w3 = seatWin([{ hwnd: 6, title: '높은 창', rect: { x: 800, y: 40, width: 900, height: 1300 } }]);
  await setup({ modules: { window: w3 } }).say('앉아 있어');
  assert.deepEqual(w3.calls, [['sitFloor']]);
});

test('LLM 동작 경로(execute window.sit)도 같은 규칙', async () => {
  const w = seatWin([CLAUDE_MAX]);
  const s = setup({ modules: { window: w } });
  const r = await s.api.execute('window.sit', {}, { origin: 'llm_action' });
  assert.equal(r.ok, true);
  assert.deepEqual(w.calls, [['sitFloor']]);
});

// ───── 2026-11-11 입회 검증: 화면 같이 보기 모니터 고르기 ─────
// DISPLAYS: 0번(id 11) 왼쪽 x=-1920, 1번(id 22, 주) x=0
function screenSetup(windows = []) {
  const calls = [];
  const screen = { start: async (o) => { calls.push(['start', o]); return { ok: true }; }, stop: async () => {} };
  const w = makeWindowMod({ windows });
  const s = setup({ modules: { window: w, screen } });
  return { s, w, calls };
}
const CLAUDE_ON2 = { hwnd: 31, title: 'Claude', rect: { x: 300, y: 100, width: 1600, height: 1000 } };
const CHROME_ON1 = { hwnd: 32, title: '새 탭 - Chrome', rect: { x: -1800, y: 100, width: 1200, height: 800 } };

test('입회: "화면 같이 보자" → 되묻기 → "클로드가 켜져잇는 화면" → Claude 창이 있는 모니터 공유', async () => {
  const { s, w, calls } = screenSetup([CLAUDE_ON2, CHROME_ON1]);
  assert.match((await s.say('화면 같이 보자', 'user_voice')).message, /몇 번 모니터를 같이 볼까\? 1번부터 2번까지/);
  const r = await s.say('클로드가 켜져잇는 화면', 'user_voice');
  assert.equal(r.handled, true);
  assert.deepEqual(calls, [['start', { displayId: 22 }]]);
  assert.match(r.message, /2번 모니터 화면 같이 볼게/);
  assert.equal(w.calls.length, 0, '캐릭터를 옮기지 않음');
  for (const [t, id] of [['크롬 있는 쪽', 11], ['지피티 켜진 화면', null]]) {
    const x = screenSetup([CLAUDE_ON2, CHROME_ON1]);
    await x.s.say('화면 같이 보자');
    const rr = await x.s.say(t);
    if (id) assert.deepEqual(x.calls, [['start', { displayId: id }]], t);
    else { assert.match(rr.message, /지피티 창을 못 찾았어/); assert.equal(x.s.api.getPending().kind, 'display'); }
  }
});

test('입회: 첫 답을 못 알아들어도 한 번 다시 묻고, "2번 화면"으로 공유(LLM으로 넘기지 않음)', async () => {
  const { s, calls } = screenSetup([]);
  await s.say('화면 같이 보자');
  const r1 = await s.say('음 그거 있잖아');
  assert.equal(r1.handled, true);
  assert.match(r1.message, /몇 번 모니터인지/);
  const r2 = await s.say('2번 화면', 'user_voice');
  assert.equal(r2.handled, true);
  assert.deepEqual(calls, [['start', { displayId: 22 }]]);
  // 두 번째로도 못 알아들으면 접는다
  const x = screenSetup([]);
  await x.s.say('화면 같이 보자');
  await x.s.say('음 그거 있잖아');
  assert.equal((await x.s.say('글쎄 모르겠네')).handled, false);
  assert.equal(x.s.api.getPending(), null);
  // 다른 명령이 오면 접고 그 명령
  const y = screenSetup([]);
  await y.s.say('화면 같이 보자');
  await y.s.say('조금 작아져');
  assert.deepEqual(y.w.calls, [['setScale', 0.85]]);
  assert.equal(y.s.api.getPending(), null);
});

test('입회: 모니터 답 여러 형태 — "2번", "두 번째", "왼쪽 모니터", "오른쪽 모니터", "주 모니터", "메인 화면"', async () => {
  for (const [t, id] of [['2번', 22], ['1번 모니터', 11], ['두 번째', 22], ['첫 번째 화면', 11], ['왼쪽 모니터', 11], ['오른쪽 모니터', 22], ['오른쪽', 22], ['주 모니터', 22], ['메인 화면', 22], ['2', 22]]) {
    const { s, calls } = screenSetup([]);
    await s.say('화면 같이 보자');
    await s.say(t);
    assert.deepEqual(calls, [['start', { displayId: id }]], t);
  }
});

test('입회: 창이 두 모니터에 다 있으면 한 번 묻는다', async () => {
  const { s, calls } = screenSetup([CLAUDE_ON2, { hwnd: 33, title: 'Claude', rect: { x: -1500, y: 100, width: 900, height: 700 } }]);
  await s.say('화면 같이 보자');
  const r = await s.say('클로드 켜진 화면');
  assert.match(r.message, /클로드 창이 1번, 2번 모니터에 다 있어/);
  await s.say('1번');
  assert.deepEqual(calls, [['start', { displayId: 11 }]]);
});

test('입회: 한 문장 — "화면 같이 보자 2번 모니터", "2번 화면 같이 보자"', async () => {
  for (const t of ['화면 같이 보자 2번 모니터', '2번 화면 같이 보자', '화면 같이 보자 1번 화면']) {
    const { s, calls } = screenSetup([]);
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(calls, [['start', { displayId: t.includes('1번') ? 11 : 22 }]], t);
  }
});

test('모니터 이동 되묻기도 같은 답 형태("다른 모니터로 가줘" 3개 → "오른쪽 모니터")', async () => {
  const three = [...DISPLAYS, { id: 33, primary: false, workArea: { x: 2560, y: 0, width: 1920, height: 1080 } }];
  const w = makeWindowMod({ displays: three });
  const s = setup({ modules: { window: w } });
  await s.say('다른 모니터로 가줘');
  await s.say('오른쪽 모니터');
  assert.deepEqual(w.calls.pop(), ['goToDisplay', 2]);
});

// ───── 재검증 04 F5·F6: 넘기기 표현과 handoff.run(앱 먼저 열고 바로 안내) ─────
test('넘기기 표현: "이거 클로드에서 해결하자" 등 → llm.solve(대상 맞춤)', () => {
  const s = setup();
  for (const [t, target] of [['이거 클로드에서 해결하자', 'claude'], ['GPT에 물어볼래', 'chatgpt'], ['클로드로 넘기자', 'claude'], ['지피티한테 맡기자', 'chatgpt'], ['챗GPT한테 물어보자', 'chatgpt'], ['이 질문 클로드에 보내자', 'claude']]) {
    const p = s.api.parse(t);
    assert.equal(p && p.intent, 'llm.solve', t);
    assert.equal(p.args.target, target, t);
  }
});

test('llm.solve는 handoff.run을 쓰고 onOpened 안내를 바로 내보낸다(자동 붙여넣기·전송 없음)', async () => {
  const calls = [];
  const handoff = {
    open: async () => { throw new Error('run이 있으면 open 직접 호출 안 함'); },
    prepare: async () => { throw new Error('run이 있으면 prepare 직접 호출 안 함'); },
    run: async (o) => {
      calls.push(['run', o.target, o.request, Array.isArray(o.recentTurns)]);
      o.onOpened({ opened: { ok: true }, message: '클로드를 열었어. 질문 정리해서 복사할게, 잠깐만!' });
      calls.push(['after-onOpened']);
      return { ok: true, copied: true, message: '클로드를 열었어. 질문 정리해서 복사했어, 붙여넣고 보내 줘. 여기서 같이 해결해보자!' };
    },
  };
  const s = setup({ modules: { llm: { handoff } } });
  s.bus.on('app.notice', () => calls.push(['notice']));
  await s.say('엑셀 매크로가 자꾸 오류 나');
  const r = await s.say('이거 클로드에서 해결하자', 'user_voice');
  assert.deepEqual(calls, [['run', 'claude', '엑셀 매크로가 자꾸 오류 나', true], ['notice'], ['after-onOpened']]);
  assert.equal(s.bus.of('app.notice')[0].message, '클로드를 열었어. 질문 정리해서 복사할게, 잠깐만!');
  assert.equal(r.ok, true);
  assert.match(r.message, /붙여넣고 보내 줘/);
  // 정리 실패(앱은 열림) → 이유와 함께 ok
  handoff.run = async () => ({ ok: true, copied: false, message: '클로드는 열어 뒀어. 그런데 질문을 정리하지 못했어(구독 사용 한도에 닿았어). 물어볼 내용을 직접 적어 줘.' });
  const r2 = await s.say('클로드로 넘기자');
  assert.match(r2.message, /\[감정:worry\].*정리하지 못했어/);
  // 열기 실패
  handoff.run = async () => ({ ok: false, copied: false, message: '클로드 앱을 찾지 못했어요 질문도 복사하지 못했어.' });
  assert.equal((await s.say('클로드로 넘기자')).ok, false);
  assert.equal(Object.keys(handoff).includes('send'), false);
});

// ───── 재검증 03 F1·F4·F7·F8 ─────
test('F1: 최대화 창 뒤에 가려진 창은 후보가 아니다 → 묻지 않고 바닥', async () => {
  const MAX2 = { hwnd: 50, title: 'E2E-MAX', maximized: true, rect: { x: 0, y: 0, width: 2560, height: 1392 } };
  const HIDDEN = { hwnd: 51, title: 'E2E-HIDDEN-BEHIND', rect: { x: 800, y: 420, width: 900, height: 900 } };
  const w = seatWin([MAX2, HIDDEN]); // 순서 = z(0이 맨 앞)
  const s = setup({ modules: { window: w } });
  const r = await s.say('앉아 있어');
  assert.deepEqual(w.calls, [['sitFloor']]);
  assert.doesNotMatch(r.message, /HIDDEN/);
  assert.equal(s.api.getPending(), null);
  // 발 높이 창(a)도 앞 창에 가려지면 제외
  const NEAR = { hwnd: 52, title: '가려진 발밑 창', rect: { x: 900, y: 1260, width: 800, height: 120 } };
  const w2 = seatWin([MAX2, NEAR]);
  await setup({ modules: { window: w2 } }).say('앉아 있어');
  assert.deepEqual(w2.calls, [['sitFloor']]);
  // 작은 창이 자리 가운데를 덮으면 제외
  const SMALL = { hwnd: 53, title: '작은 창', rect: { x: 1150, y: 100, width: 100, height: 600 } }; // 위가 너무 높아 자신은 앉을 수 없음
  const w3 = seatWin([SMALL, { ...HIDDEN }]);
  await setup({ modules: { window: w3 } }).say('앉아 있어');
  assert.deepEqual(w3.calls, [['sitFloor']]);
});

test('F8: 몸 앞 창의 아래 끝이 발보다 위여도 위 가장자리가 앉을 만하면 묻는다', async () => {
  const UPPER = { hwnd: 60, title: '위쪽 창', rect: { x: 900, y: 700, width: 800, height: 410 } }; // 아래 끝 1110 < 발 1279
  const w = seatWin([UPPER]);
  const s = setup({ modules: { window: w } });
  assert.equal((await s.say('앉아 있어')).message, '[동작:tilt] 바닥에 앉을까, 이 창("위쪽 창") 위에 앉을까?');
  // 몸과 겹치지 않는(캐릭터 위쪽 600보다 위에서 끝나는) 창은 제외
  const w2 = seatWin([{ hwnd: 61, title: '먼 위 창', rect: { x: 900, y: 200, width: 800, height: 300 } }]);
  await setup({ modules: { window: w2 } }).say('앉아 있어');
  assert.deepEqual(w2.calls, [['sitFloor']]);
});

test('F4: "일어나", "일어나줘", "일어나죠", "일어서", "그만 앉아" → standUp', async () => {
  for (const t of ['일어나', '일어나줘', '일어나죠', '일어서', '그만 앉아']) {
    const w = seatWin([], 'sitFloor');
    w.placement.standUp = () => { w.calls.push(['standUp']); return Promise.resolve({ ok: true }); };
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls, [['standUp']], t);
    assert.match(r.message, /일어났어/);
  }
  const w = seatWin([], 'stand');
  w.placement.standUp = () => { throw new Error('부르면 안 됨'); };
  assert.match((await setup({ modules: { window: w } }).say('일어나')).message, /서 있어/);
  assert.equal(setup().api.parse('일어나?'), null);
  assert.ok(setup().api.intents.includes('window.standUp'));
});

test('F7: 모니터 되묻기에 주 모니터가 몇 번인지 함께 말한다', async () => {
  const calls = [];
  const screen = { start: async (o) => { calls.push(o); return { ok: true }; }, stop: async () => {} };
  const NUMBERED = [{ ...DISPLAYS[1] }, { ...DISPLAYS[0] }]; // 창 팀 getDisplays 순서(Windows 번호): 1번 = 주
  const s = setup({ modules: { window: makeWindowMod({ displays: NUMBERED }), screen } });
  assert.match((await s.say('화면 같이 보자')).message, /1번부터 2번까지 있어\. 주 모니터는 1번이야\./);
  await s.say('메인 화면');
  assert.deepEqual(calls, [{ displayId: 22 }]);
  const s2 = setup({ modules: { window: makeWindowMod({ displays: [...NUMBERED, { id: 33, workArea: { x: 2560, y: 0, width: 1920, height: 1080 } }] }) } });
  assert.match((await s2.say('다른 모니터로 가줘')).message, /주 모니터는 1번이야/);
});

// ───── 재검증 02 음성 인식 정규화(받아쓰기 그대로) ─────
test('STT 오인식 고치기: 원문으로 안 될 때만', () => {
  const s = setup();
  const P = (t) => { const p = s.api.parse(t); return p && p.intent; };
  const cases = [
    ['목소리 거쳐', 'voice.output'], ['목소리 거주어', 'voice.output'], ['화면 공유 거죠', 'screen.stop'], ['마이크 고쳐', 'mic.set'], ['음성 거쳐요', 'voice.output'],
    ['오른쪽 아래로 가져와', 'window.moveTo'], ['숨어 주어', 'window.hide'], ['오른쪽 아래로 가 저요', 'window.moveTo'], ['오른쪽 아래로 갖출래', 'window.moveTo'],
    ['집중 모두 켜줘', 'settings.focus'], ['집중 모두 거쳐', 'settings.focus'], ['이건 이자죠', 'memory.forget'], ['그거 이자죠', 'memory.forget'],
    ['돌아다녀도드', 'window.startRoam'], ['산책해도드', 'window.startRoam'], ['가리지나', 'window.stepAside'], ['돌아다니지나', 'window.stopRoam'],
    ['타임업 취소해줘', 'timer.cancel'], ['5분 타임은 맞춰줘', 'timer.set'], ['체스 GPT 열어줘', 'llm.open'], ['체즈 GPT 열어줘', 'llm.open'],
    ['지금 몇이야', 'time.now'], ['몇이예요', 'time.now'], ['이 창의 기대죠', 'window.lean'], ['이 창을 기대줘', 'window.lean'],
    ['음 소거해줘', 'voice.output'], ['2번 모니카로 가줘', 'window.goToDisplay'], ['소리 끼워줘', 'voice.volumeUp'],
  ];
  for (const [t, intent] of cases) assert.equal(P(t), intent, t);
  assert.equal(s.api.parse('집중 모두 거쳐').args.on, false);
  assert.equal(s.api.parse('목소리 거쳐').args.on, false);
  // 함정 문장: 명령이 되면 안 됨
  for (const t of ['물 좀 가져와', '이거 가져와', '그 사람 주어가 없어', '시간이 벌써 지나', '어제 잘 지냈지 마', '그거 좋도드', '선물 가져와 줘', '목소리 고쳐야 해', '집중 모두 다 해', '타임은 금이야', '내일 같이 가죠', '그거 좋죠', '기대된다!', '그 영화 진짜 기대돼', '친구가 비켜 달래']) {
    assert.equal(P(t), null, t);
  }
});

test('요청 어미로 끝나는 물음("…줄래?")은 질문으로 막지 않는다', () => {
  const s = setup();
  for (const [t, intent] of [['숨어 줄래?', 'window.hide'], ['앉아 줄래?', 'window.sit'], ['바닥에 앉아 줄래?', 'window.sitFloor'], ['이 창에 기대 줄래?', 'window.lean'], ['가만히 있어 줄래?', 'window.stopRoam'], ['숨어 줄 수 있어?', 'window.hide']]) {
    const p = s.api.parse(t);
    assert.equal(p && p.intent, intent, t);
  }
  for (const t of ['앉아 있어?', '숨어 있어?', '바닥에 앉아 있어?']) assert.equal(s.api.parse(t), null, t);
});

test('이름 변형 부름말: 희요리·히오리·이요리·희유리·히요리의', () => {
  const s = setup();
  for (const t of ['희요리 비켜줘', '히오리야 숨어줘', '이요리 비켜줘', '희유리 비켜줘', '히요리의 비켜줘', '숨어줘 희요리야']) {
    assert.ok(s.api.parse(t), t);
  }
});

test('음성 "기억해"(줘·둬·놔 없음)·"기억해?"는 저장 요청이 아니다', async () => {
  const items = [];
  const memory = { remember: async (t) => { items.push(t); return { text: t }; }, parseMemoryIntent: require('../../app/main/memory/intent.js').parseMemoryIntent };
  const s = setup({ modules: { memory } });
  assert.equal((await s.say('내 생일 기억해', 'user_voice')).handled, false);
  assert.equal((await s.say('내 생일 기억해?', 'user_chat')).handled, false);
  assert.equal(items.length, 0);
  assert.equal((await s.say('내 생일은 3월 2일이야 기억해줘', 'user_voice')).handled, true);
  assert.equal((await s.say('이건 기억해 둬', 'user_voice')).handled, true);
  assert.equal(items.length, 2);
});

test('되묻기 답 오인식: "두 번 하면", "오른쪽 가면", "메인 아년", "매일 안녕", "그럼 있는 족", "두 번으로 가죠"', async () => {
  const CHROME = { hwnd: 32, title: '새 탭 - Chrome', rect: { x: -1800, y: 100, width: 1200, height: 800 } };
  for (const [t, id] of [['두 번 하면', 22], ['2번 안연', 22], ['오른쪽 가면', 22], ['메인 아년', 22], ['매일 안녕', 22], ['그럼 있는 족', 11], ['두 번으로 가죠', 22]]) {
    const calls = [];
    const screen = { start: async (o) => { calls.push(o); return { ok: true }; }, stop: async () => {} };
    const s = setup({ modules: { window: makeWindowMod({ windows: [CHROME] }), screen } });
    await s.say('화면 같이 보자');
    await s.say(t, 'user_voice');
    assert.deepEqual(calls, [{ displayId: id }], t);
  }
});

// ───── 재검증 01(대화·명령) ─────
function memFake({ candidates = [{ id: 'a1', text: '우리 집은 망원동이야' }] } = {}) {
  const calls = [];
  const mem = {
    calls,
    parseMemoryIntent: require('../../app/main/memory/intent.js').parseMemoryIntent,
    remember: async (t) => { calls.push(['remember', t]); return { text: t }; },
    forget: async (q, o) => {
      calls.push(['forget', q, o || null]);
      if (o && o.confirm) return { deleted: candidates.filter((c) => o.ids.includes(c.id)) };
      if (/^(?:응|그거)$/.test(q)) return { needClarify: true, candidates: [], deleted: [] };
      return { needConfirm: true, candidates, deleted: [] };
    },
  };
  return mem;
}

test('#1·#6: 잊기 확인에 "응 잊어줘"·"네 지워 주세요"·"응 지워"·"그래 잊어"·"응, 지워 줘"는 "예"(새 잊기 아님)', async () => {
  for (const ans of ['응 잊어줘', '네 지워 주세요', '응 지워', '그래 잊어', '응, 지워 줘', '응']) {
    const mem = memFake();
    const s = setup({ modules: { memory: mem } });
    await s.say('주소 잊어줘');
    assert.equal(s.api.getPending().kind, 'forgetConfirm');
    const r = await s.say(ans);
    assert.deepEqual(mem.calls.map((c) => [c[0], c[1], c[2] && c[2].ids]), [['forget', '주소', null], ['forget', '주소', ['a1']]], ans);
    assert.match(r.message, /잊었어: "우리 집은 망원동이야"/, ans);
    assert.equal(s.api.getPending(), null);
  }
});

test('#2: 확인 중 "그거 잊어줘"/"그거 지워" = 예(후보 1개), 후보 여럿이면 어느 것인지 다시 묻기', async () => {
  for (const ans of ['그거 잊어줘', '그거 지워']) {
    const mem = memFake();
    const s = setup({ modules: { memory: mem } });
    await s.say('주소 잊어줘');
    await s.say(ans);
    assert.deepEqual(mem.calls[1][2].ids, ['a1'], ans);
  }
  const two = [{ id: 'a1', text: '우리 집은 망원동이야' }, { id: 'a2', text: '회사 주소는 강남이야' }];
  const mem = memFake({ candidates: two });
  const s = setup({ modules: { memory: mem } });
  await s.say('주소 잊어줘');
  assert.match((await s.say('그거 잊어줘')).message, /어느 거야\?/);
  assert.equal(mem.calls.length, 1);
  await s.say('2번');
  assert.deepEqual(mem.calls[1][2].ids, ['a2']);
});

test('#2: 확인이 없을 때 "그거 잊어줘"는 방금 기억한 것, 모르면 되묻기(오래된 아무 말 아님)', async () => {
  const mem = memFake();
  const s = setup({ modules: { memory: mem } });
  await s.say('오늘은 코드 연습했어'); // 명령 아님(오래된 말)
  s.clock.advance(5 * 60_000);
  assert.match((await s.say('그거 잊어줘')).message, /뭘 잊을지/);
  assert.equal(mem.calls.length, 0);
  await s.say('내 혈액형은 A형이야 기억해줘');
  await s.say('그거 잊어줘');
  assert.deepEqual(mem.calls.at(-1).slice(0, 2), ['forget', '내 혈액형은 A형이야']);
  // 바로 앞(2분 안) 사용자 말은 대상이 될 수 있다
  const mem2 = memFake();
  const s2 = setup({ modules: { memory: mem2 } });
  await s2.say('우리 집 비밀번호 힌트는 고양이야');
  await s2.say('이거 잊어줘');
  assert.deepEqual(mem2.calls.at(-1).slice(0, 2), ['forget', '우리 집 비밀번호 힌트는 고양이야']);
  // 확인 없이 "응 잊어줘"는 "응"을 잊지 않는다
  const mem3 = memFake();
  const s3 = setup({ modules: { memory: mem3 } });
  assert.match((await s3.say('응 잊어줘')).message, /뭘 잊을지/);
  assert.equal(mem3.calls.length, 0);
});

test('기억 팀 needClarify → "무엇을 잊을까?"(확인 대기 없음, 저장 안 함)', async () => {
  const mem = memFake();
  mem.forget = async (q) => { mem.calls.push(['forget', q]); return { needClarify: true, candidates: [], deleted: [] }; };
  const s = setup({ modules: { memory: mem } });
  const r = await s.say('그 얘기 잊어줘');
  assert.equal(r.message, '[동작:tilt] 무엇을 잊을까? 예: "내 주소 잊어줘"');
  assert.equal(r.noSave, true);
  assert.equal(s.api.getPending(), null);
});

test('#5: 잠금 확인 "응 잠가"·"응 잠가줘"·"그래 잠가"·"네 잠궈 주세요" → 잠금, 못 알아들으면 한 번 다시 묻기', async () => {
  for (const ans of ['응 잠가', '응 잠가줘', '그래 잠가', '네 잠궈 주세요', '어 잠가']) {
    const s = setup();
    await s.say('잠가줘');
    const r = await s.say(ans);
    assert.equal(s.lockCalls.length, 1, ans);
    assert.match(r.message, /잠글게/);
  }
  const s = setup();
  await s.say('잠가줘');
  assert.match((await s.say('음 글쎄')).message, /잠글까\?/);
  assert.equal(s.api.getPending().kind, 'lockConfirm');
  await s.say('응');
  assert.equal(s.lockCalls.length, 1);
  const s2 = setup();
  await s2.say('잠가줘');
  await s2.say('아니');
  assert.equal(s2.lockCalls.length, 0);
});

test('#4·#12: "기억해 줄래?"·"잊어 줄래?"·"…줄 수 있어?"·"기억해죠"·"잊어죠"는 요청', async () => {
  const mem = memFake();
  const s = setup({ modules: { memory: mem } });
  for (const [t, kind, content] of [['내 혈액형은 A형이야 기억해 줄래?', 'remember', '내 혈액형은 A형이야'], ['내 생일 3월 2일이야 기억해 줄 수 있어?', 'remember', '내 생일 3월 2일이야'], ['내 이름은 민수야 기억해죠', 'remember', '내 이름은 민수야'], ['고양이 이름 잊어 줄래?', 'forget', '고양이 이름'], ['혈액형 잊어 줄 수 있어?', 'forget', '혈액형'], ['매운 거 잊어죠', 'forget', '매운 거']]) {
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(mem.calls.at(-1).slice(0, 2), [kind, content], t);
    s.api.tryHandle({ text: '취소', origin: 'user_chat' });
  }
  // 남의 말 전하기는 여전히 아님
  assert.equal(s.api.parse('내 친구가 컴퓨터 잠가 달래'), null);
  assert.equal(s.api.parse('친구가 비켜 달래'), null);
});

test('#12: "지금 몇시죠?", "오늘 며칠이죠?", "날짜 좀 알려줘", "클로드에서 해결하죠"', async () => {
  const s = setup();
  assert.match((await s.say('지금 몇시죠?')).message, /^지금은 오후 3시 25분이야/);
  assert.match((await s.say('오늘 며칠이죠?')).message, /11월 11일/);
  assert.match((await s.say('날짜 좀 알려줘')).message, /11월 11일/);
  assert.equal(s.api.parse('클로드에서 해결하죠').intent, 'llm.solve');
  assert.equal(s.api.parse('그거 좋죠'), null);
  assert.equal(s.api.parse('내일 같이 가죠'), null);
});

test('#7·#8: 기대기 제목 되묻기 — 관계없는 말은 가로채지 않고, 앱 별칭으로 찾는다', async () => {
  const wins = [
    { hwnd: 1, title: 'Claude', rect: { x: 1400, y: 300, width: 800, height: 900 } },
    { hwnd: 2, title: 'ChatGPT - Chrome', rect: { x: 400, y: 300, width: 590, height: 900 } },
    { hwnd: 3, title: '홈 - 파일 탐색기', rect: { x: 1500, y: 1000, width: 500, height: 300 } },
  ];
  const w = makeWindowMod({ windows: wins });
  const s = setup({ modules: { window: w } });
  assert.match((await s.say('클로드 창에 기대 줘')).message, /"Claude" 창에 기댈게/);
  assert.deepEqual(w.calls.pop(), ['leanOn', 1]);
  assert.match((await s.say('지피티 창에 기대줘')).message, /ChatGPT/);
  assert.deepEqual(w.calls.pop(), ['leanOn', 2]);
  assert.match((await s.say('탐색기 창에 기대줘')).message, /파일 탐색기/);
  // 되묻기 중 "1번 모니터로 다시 돌아와 줄래?" → 되묻기 접고 모니터 이동
  const near = [
    { hwnd: 4, title: '메모장 A', rect: { x: 700, y: 600, width: 400, height: 600 } },
    { hwnd: 5, title: '메모장 B', rect: { x: 1300, y: 600, width: 400, height: 600 } },
  ];
  const w2 = makeWindowMod({ windows: near });
  const s2 = setup({ modules: { window: w2 } });
  assert.match((await s2.say('이 창에 기대줘')).message, /어느 창에 기댈까/);
  const r = await s2.say('1번 모니터로 다시 돌아와 줄래?');
  assert.doesNotMatch(r.message || '', /제목의 창을 못 찾았어/);
  assert.deepEqual(w2.calls.pop(), ['goToDisplay', 0]);
  // 관계없는 일반 문장도 가로채지 않음
  await s2.say('이 창에 기대줘');
  assert.equal((await s2.say('오늘 점심 뭐 먹지?')).handled, false);
  // 짧은 제목 답은 그대로 처리
  await s2.say('이 창에 기대줘');
  await s2.say('메모장 B');
  assert.deepEqual(w2.calls.pop(), ['leanOn', 5]);
});

test('#10·#16·#11: "저쪽/다른 모니터로 좀 가 볼래?"(2개면 묻지 않음), "메인 모니터로 와줘", "1번 모니터로 돌아와", "2번 모니터 가줘"', async () => {
  for (const [t, cur, want] of [['저쪽 모니터로 좀 가 볼래?', 22, 0], ['다른 모니터로 좀 가 볼래?', 11, 1], ['메인 모니터로 와줘', 11, 1], ['1번 모니터로 돌아와', 22, 0], ['1번 모니터로 다시 돌아와 줄래?', 22, 0], ['2번 모니터 가줘', 11, 1]]) {
    const w = makeWindowMod({ curDisplay: cur });
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls.pop(), ['goToDisplay', want], t);
    assert.equal(s.api.getPending(), null, t);
  }
});

test('#19: 이미 그 모니터에 있으면 "이미 있어"', async () => {
  const w = makeWindowMod({ curDisplay: 22 });
  const s = setup({ modules: { window: w } });
  assert.match((await s.say('2번 모니터로 가줘')).message, /나 지금 2번 모니터에 있어/);
  assert.equal(w.calls.length, 0);
});

test('#9: 앉을 곳 되묻기에 "밑으로 내려와서 좀 쉬어" → 바닥', async () => {
  const w = seatWin([BEHIND]);
  const s = setup({ modules: { window: w } });
  await s.say('앉아 있어');
  await s.say('밑으로 내려와서 좀 쉬어');
  assert.deepEqual(w.calls, [['sitFloor']]);
});

test('#15·#20: 정리할 진짜 질문이 없으면 "어떤 질문을 정리할까?"(실패한 명령 문장을 복사하지 않음)', async () => {
  const calls = [];
  const handoff = {
    open: async () => ({ ok: true }),
    prepare: async (o) => { calls.push(['prepare', o.request]); return { ok: true }; },
    run: async (o) => { calls.push(['run', o.request]); return { ok: true, copied: !!o.request, message: '열었어.' }; },
  };
  const s = setup({ modules: { llm: { handoff } } });
  await s.say('그거 좀 해줘');
  const r = await s.say('질문 정리해서 복사해줘');
  assert.equal(r.message, '[동작:tilt] 어떤 질문을 정리할까? 물어볼 내용을 먼저 말해 줘.');
  assert.equal(calls.length, 0);
  await s.say('엑셀에서 중복된 행을 지우는 매크로를 어떻게 만들어야 할지 모르겠어');
  await s.say('질문 정리해서 복사해줘');
  assert.deepEqual(calls.pop(), ['prepare', '엑셀에서 중복된 행을 지우는 매크로를 어떻게 만들어야 할지 모르겠어']);
});

// ───── 재검증 01·04 2회차 ─────
test('2회차 #1: "옆 창에 기대 줄래?" — "옆"은 제목이 아니라 가장 가까운 옆 창(묻지 않음)', async () => {
  const wins = [
    { hwnd: 4, title: '메모장 A', rect: { x: 700, y: 600, width: 400, height: 600 } }, // 오른쪽 끝 1100 (가운데 1200에서 100)
    { hwnd: 5, title: '메모장 B', rect: { x: 1260, y: 600, width: 400, height: 600 } }, // 왼쪽 끝 1260 (60)
  ];
  for (const t of ['옆 창에 기대 줄래?', '바로 옆 창에 기대줘', '가까운 창에 기대줘']) {
    const w = makeWindowMod({ windows: wins });
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.doesNotMatch(r.message, /제목의 창을 못 찾았어/, t);
    assert.deepEqual(w.calls.pop(), ['leanOn', 5], t);
    assert.equal(s.api.getPending(), null, t);
  }
});

test('2회차 #3·04 R1: 질문 정리·넘기기는 1분 안의 진짜 질문만, 없으면 묻고 "복사했어"라고 하지 않음', async () => {
  const calls = [];
  const handoff = {
    open: async (t) => { calls.push(['open', t]); return { ok: true }; },
    prepare: async (o) => { calls.push(['prepare', o.request]); return { ok: true, copied: true }; },
    run: async (o) => { calls.push(['run', o.request]); return { ok: true, copied: true, message: '정리해서 복사했어.' }; },
  };
  const s = setup({ modules: { llm: { handoff } } });
  const ASK = '[동작:tilt] 어떤 질문을 정리할까? 물어볼 내용을 먼저 말해 줘.';
  for (const chat of ['응 그래서 손가락이 아파', '너 앉아 있는 거 귀엽다', '화면 잠그는 기능 있어?', '지금 화면에 뭐 있어?']) {
    await s.say(chat);
    assert.equal((await s.say('질문 정리해서 복사해줘')).message, ASK, chat);
    assert.equal((await s.say('질문 정리해서 복사해 주세요')).message, ASK, chat);
  }
  // 넘기기: 질문이 없으면 앱만 열고 복사했다고 하지 않음
  for (const t of ['GPT에 물어볼래', '이거 GPT한테 넘겨 줄 수 있어?']) {
    const r = await s.say(t);
    assert.equal(r.handled, true, t);
    assert.doesNotMatch(r.message, /복사했어/, t);
    assert.deepEqual(calls.pop(), ['open', 'chatgpt'], t);
  }
  assert.equal(calls.length, 0);
  // 진짜 질문(1분 안) → 그 질문
  await s.say('파이썬에서 CSV 파일 합치는 방법을 모르겠어');
  await s.say('질문 정리해서 복사해줘');
  assert.deepEqual(calls.pop(), ['prepare', '파이썬에서 CSV 파일 합치는 방법을 모르겠어']);
  // 1분이 지나면 쓰지 않음
  s.clock.advance(61_000);
  assert.equal((await s.say('질문 정리해서 복사해줘')).message, ASK);
  // 복사가 안 됐으면 "복사했어"라고 하지 않음
  handoff.prepare = async () => ({ ok: true, copied: false, message: '클립보드에 복사하지 못했어.' });
  await s.say('엑셀 수식이 자꾸 오류 나는데 왜 그런지 모르겠어');
  const r = await s.say('질문 정리해서 복사해줘');
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.message, /복사했어\./);
});

test('2회차 #5: 넘기기 맥락에서 명령 말과 명령 답을 뺀다', async () => {
  let got = null;
  const handoff = { open: async () => ({ ok: true }), run: async (o) => { got = o.recentTurns; return { ok: true, copied: true, message: '복사했어.' }; } };
  const turns = [
    { role: 'user', text: 'CSV 두 개를 합치고 싶어' }, { role: 'assistant', text: '어떤 열로 합칠까?' },
    { role: 'user', text: '잠가줘' }, { role: 'assistant', text: '컴퓨터 화면을 잠글까?' },
    { role: 'user', text: '음 글쎄' }, { role: 'assistant', text: '컴퓨터를 잠글까?' },
    { role: 'user', text: '아니' }, { role: 'assistant', text: '알았어, 안 잠글게.' },
    { role: 'user', text: '조금 작아져' }, { role: 'assistant', text: '조금 작아졌어. (85%)' },
    { role: 'user', text: 'id 열 기준으로 합치는 방법이 궁금해' },
  ];
  const memory = { getContext: async () => ({ recentTurns: turns }), parseMemoryIntent: () => null };
  const s = setup({ modules: { llm: { handoff }, memory } });
  await s.say('id 열 기준으로 합치는 방법이 궁금해');
  await s.say('클로드에서 해결하자');
  assert.deepEqual(got.map((t) => t.text), ['CSV 두 개를 합치고 싶어', '어떤 열로 합칠까?', 'id 열 기준으로 합치는 방법이 궁금해']);
});

test('2회차 #7: "…있는데 그거 좀 기억해 줄래"는 군말 없이 저장', async () => {
  const items = [];
  const memory = { remember: async (t) => { items.push(t); return { text: t }; }, parseMemoryIntent: require('../../app/main/memory/intent.js').parseMemoryIntent };
  const s = setup({ modules: { memory } });
  await s.say('나 다음 주에 시험 있는데 그거 좀 기억해 줄래');
  assert.equal(items[0], '나 다음 주에 시험 있어');
  await s.say('내 생일은 3월 2일이야 한번 기억해줘');
  assert.doesNotMatch(items[1], /한번$/);
});

test('2회차 #11: 잊기 확인으로 지운 직후 "이건 잊어줘"는 지운 것을 다시 잡지 않고 묻는다', async () => {
  const mem = memFake();
  const s = setup({ modules: { memory: mem } });
  await s.say('우리 집은 망원동이야 기억해줘');
  await s.say('주소 잊어줘');
  await s.say('응');
  const n = mem.calls.length;
  const r = await s.say('이건 잊어줘');
  assert.match(r.message, /뭘 잊을지/);
  assert.equal(mem.calls.length, n);
});

test('2회차 #8: 전체화면인 모니터로 가면 숨어 있겠다고 말한다', async () => {
  const w = makeWindowMod({ curDisplay: 22 });
  w.fullscreenOnDisplay = (id) => id === 11;
  const s = setup({ modules: { window: w } });
  const r = await s.say('저쪽 모니터로 좀 가 볼래?');
  assert.deepEqual(w.calls.pop(), ['goToDisplay', 0]);
  assert.match(r.message, /1번 모니터로 갈게\. 그런데 거기는 지금 전체화면이라 가면 숨어 있을게\./);
  const w2 = makeWindowMod({ curDisplay: 11 });
  w2.fullscreenOnDisplay = () => false;
  assert.doesNotMatch((await setup({ modules: { window: w2 } }).say('2번 모니터로 가줘')).message, /전체화면/);
});

test('AI 동작 window.goToDisplay {display:"other"} — 모니터 2개면 다른 모니터로', async () => {
  const w = makeWindowMod({ curDisplay: 22 });
  const s = setup({ modules: { window: w } });
  const r = await s.api.execute('window.goToDisplay', { display: 'other' }, { origin: 'llm_action' });
  assert.equal(r.ok, true);
  assert.deepEqual(w.calls.pop(), ['goToDisplay', 0]);
});

test('2회차 #9: 규칙이 못 잡던 12개 표현', () => {
  const s = setup();
  const P = (t) => { const p = s.api.parse(t); return p && p.intent; };
  for (const [t, intent] of [
    ['가운데로 와줘', 'window.moveTo'], ['오른쪽 아래로 와', 'window.moveTo'], ['왼쪽 위로 가 볼래?', 'window.moveTo'],
    ['비켜 봐 줄래?', 'window.stepAside'], ['비켜바', 'window.stepAside'], ['이제 나와도 돼', 'window.show'],
    ['맘대로 돌아다녀도 돼', 'window.startRoam'], ['히요리 씨, 오른쪽 위로 가 주실래요?', 'window.moveTo'],
    ['바닥에 앉아 있을래?', 'window.sitFloor'], ['그만 앉아 있고 일어나', 'window.standUp'], ['그만 기대고 일어나', 'window.standUp'],
    ['오늘 무슨 요일이죠?', 'time.date'],
  ]) assert.equal(P(t), intent, t);
  assert.equal(s.api.parse('히요리 씨, 오른쪽 위로 가 주실래요?').args.corner, 'top-right');
  for (const t of ['영화 볼래?', '이리 와', '같이 갈래?', '친구가 타이머 맞춰 달래', '어제 잠깐 일어났다가', '고양이가 일어났어', '10분 동안 뭐 하지']) assert.equal(P(t), null, t);
});

// ───── 재검증 03 2회차 R2-1·R2-2 ─────
test('R2-1: 창 위에 앉으러 가다가 새 명령이 이어받으면 바닥에 앉지도, 실패를 말하지도 않음', async () => {
  const w = seatWin([BEHIND]);
  w.placement.sitOn = (h) => { w.calls.push(['sitOn', h]); return Promise.resolve({ ok: false, message: '다른 동작으로 바뀌었어요', cancelled: true }); };
  const s = setup({ modules: { window: w } });
  await s.say('앉아 있어');
  const r = await s.say('창 위');
  assert.deepEqual(w.calls, [['sitOn', 8]]);
  assert.equal(r.ok, true);
  assert.equal(r.message, undefined);
});

test('R2-1: 다가가는 중 창이 내려가면 "창이 내려가서 바닥에 앉았어"', async () => {
  const w = seatWin([BEHIND]);
  w.placement.sitOn = (h) => { w.calls.push(['sitOn', h]); return Promise.resolve({ ok: false, lost: true, message: '창이 내려갔어요' }); };
  const s = setup({ modules: { window: w } });
  await s.say('앉아 있어');
  const r = await s.say('창 위에');
  assert.deepEqual(w.calls, [['sitOn', 8], ['sitFloor']]);
  assert.equal(r.message, '[동작:nod] 창이 내려가서 바닥에 앉았어.');
  assert.doesNotMatch(r.message, /다른 동작/);
});

test('R2-2: 옆 창이 없으면 맨 앞(최대화) 창이 아니라 가까운 기댈 수 있는 창', async () => {
  const wins = [
    { hwnd: 1, title: 'Chrome', maximized: true, rect: { x: 0, y: 0, width: 2560, height: 1392 } },
    { hwnd: 2, title: '먼 창', rect: { x: 2300, y: 600, width: 200, height: 700 } },  // 옆면까지 1100
    { hwnd: 3, title: '가까운 창', rect: { x: 1700, y: 500, width: 400, height: 800 } }, // 옆면까지 500
    { hwnd: 4, title: '높이 뜬 창', rect: { x: 1500, y: 50, width: 300, height: 200 } }, // 팔꿈치 높이 밖
  ];
  const w = makeWindowMod({ windows: wins });
  const s = setup({ modules: { window: w } });
  const r = await s.say('이 창에 기대줘');
  assert.deepEqual(w.calls.pop(), ['leanOn', 3]);
  assert.match(r.message, /가까운 창/);
  const w2 = makeWindowMod({ windows: [wins[0], wins[3]] });
  assert.match((await setup({ modules: { window: w2 } }).say('이 창에 기대줘')).message, /기댈 창이 근처에 없어\. 기댈 창 옆으로 데려다 줄래\?/);
  assert.equal(w2.calls.length, 0);
});

test('PM-B R-03: 기능이 뭔지·어떻게 쓰는지 묻는 말은 명령이 아니다', async () => {
  const memory = { parseMemoryIntent: require('../../app/main/memory/intent.js').parseMemoryIntent, remember: async () => ({}), forget: async () => ({}) };
  const s = setup({ modules: { memory } });
  for (const t of ['기억 목록이 뭐야', '기억 목록이 뭐야?', '타이머가 뭐지', '집중 모드는 뭐하는 거야', '화면 같이 보기는 어떻게 해?', '음소거가 뭐예요?', '기억해줘는 어떻게 써?']) {
    const r = await s.say(t);
    assert.equal(r.handled, false, t);
  }
  assert.equal(s.bus.of('ui.openSettings').length, 0);
  for (const [t, intent] of [['기억 목록 보여줘', 'memory.list'], ['뭐 기억하고 있어?', 'memory.list'], ['지금 몇 시야', 'time.now'], ['오늘 무슨 요일이야', 'time.date']]) {
    assert.equal(s.api.parse(t).intent, intent, t);
  }
});

// ───── PM-A 재검증 후 J1·J2·J3 ─────
test('J1: 바닥에 앉아 있어도 "저 창 위에 올라가서 앉아줘"/"창 위에 앉아"는 창을 고른다', async () => {
  for (const t of ['저 창 위에 올라가서 앉아줘', '창 위에 앉아', '창 위에 올라가서 앉아 볼래?']) {
    const w = seatWin([BEHIND], 'sitFloor');
    const s = setup({ modules: { window: w } });
    const r = await s.say(t, 'user_voice');
    assert.equal(r.handled, true, t);
    assert.deepEqual(w.calls, [['sitOn', 8]], t);
    assert.doesNotMatch(r.message, /바닥에 앉아 있을게/, t);
  }
  // 그냥 "앉아 있어"는 지금 자리 유지
  const w = seatWin([BEHIND], 'sitFloor');
  assert.match((await setup({ modules: { window: w } }).say('앉아 있어')).message, /응, 여기 바닥에 앉아 있을게/);
  assert.equal(w.calls.length, 0);
  // 앉을 만한 창이 없으면 이유를 말하고 바닥에 그대로
  const w2 = seatWin([CLAUDE_MAX], 'sitFloor');
  const r2 = await setup({ modules: { window: w2 } }).say('창 위에 앉아');
  assert.match(r2.message, /올라가 앉을 만한 창이 안 보여/);
  assert.equal(w2.calls.length, 0);
  // 서 있을 때도 창 위를 분명히 말하면 묻지 않고 그 창
  const w3 = seatWin([BEHIND], 'stand');
  await setup({ modules: { window: w3 } }).say('창 위에 올라가서 앉아줘');
  assert.deepEqual(w3.calls, [['sitOn', 8]]);
});

test('J2: 화면 대화는 정리할 질문·맥락에서 빼고, 정리 중 안내를 바로 보내며 결과는 alwaysDeliver', async () => {
  const calls = [];
  let ctxTurns = null;
  const handoff = {
    open: async () => ({ ok: true }),
    prepare: async (o) => { calls.push(o.request); ctxTurns = o.recentTurns; return { ok: true, copied: true }; },
  };
  const s = setup({ modules: { llm: { handoff } } });
  const ASK = '[동작:tilt] 어떤 질문을 정리할까? 물어볼 내용을 먼저 말해 줘.';
  for (const t of ['화면에 뭐 있어?', '저거 봤어?', '방금 뭐였지?', '지금 화면에 뭐 나와?']) {
    await s.say(t);
    s.bus.emitEvent('chat.message', { role: 'assistant', text: '빨간 사과가 세 개 보여.', kind: 'reply' });
    assert.equal((await s.say('질문 정리해서 복사해줘')).message, ASK, t);
  }
  assert.equal(calls.length, 0);
  assert.equal(s.bus.of('app.notice').length, 0, '정리할 게 없으면 안내도 없음');
  await s.say('파이썬으로 엑셀 파일 두 개 합치는 방법 알고 싶어');
  const r = await s.say('질문 정리해서 복사해줘');
  assert.deepEqual(calls, ['파이썬으로 엑셀 파일 두 개 합치는 방법 알고 싶어']);
  assert.equal(s.bus.of('app.notice').at(-1).message, '질문 정리하는 중이야, 잠깐만!');
  assert.equal(r.alwaysDeliver, true);
  assert.ok(!ctxTurns.some((t) => /화면|사과|저거 봤어|방금 뭐였지/.test(t.text)), JSON.stringify(ctxTurns));
  // 넘기기(run) 결과도 alwaysDeliver
  handoff.run = async () => ({ ok: true, copied: true, message: '복사했어.' });
  await s.say('파이썬으로 엑셀 파일 두 개 합치는 방법 알고 싶어');
  assert.equal((await s.say('클로드에서 해결하자')).alwaysDeliver, true);
});

test('J3: 기대기 후보에서 최대화·전체화면 창 제외("Claude" 최대화, 게임 전체화면)', async () => {
  const wins = [
    { hwnd: 1, title: 'Claude', maximized: true, rect: { x: 0, y: 0, width: 2560, height: 1392 } },
    { hwnd: 2, title: 'Game', rect: { x: 0, y: 0, width: 2560, height: 1440 } }, // 전체화면(최대화 표시 없음)
    { hwnd: 3, title: '메모장', rect: { x: 1300, y: 600, width: 500, height: 700 } },
  ];
  const w = makeWindowMod({ windows: wins });
  const s = setup({ modules: { window: w } });
  await s.say('이 창에 기대줘');
  assert.deepEqual(w.calls.pop(), ['leanOn', 3]);
  await s.say('옆 창에 기대 줄래?');
  assert.deepEqual(w.calls.pop(), ['leanOn', 3]);
  const r = await s.say('클로드 창에 기대줘');
  assert.match(r.message, /"Claude" 창은 화면을 꽉 채우고 있어서/);
  assert.equal(w.calls.length, 0);
  const w2 = makeWindowMod({ windows: wins.slice(0, 2) });
  assert.match((await setup({ modules: { window: w2 } }).say('이 창에 기대줘')).message, /기댈 창이 근처에 없어/);
  assert.equal(w2.calls.length, 0);
});
