'use strict';
// 카테고리 11 — 간단한 명령. 대화 조율이 사용자 입력마다 tryHandle을 먼저 부른다.
// LLM은 여기 명령을 실행하지 않는다. 사용자가 직접 말하거나 쓴 문장(origin user_voice/user_chat)만 실행한다.
// 다른 팀 기능이 아직 없으면 실행한 척하지 않고 "아직 준비되지 않았어"라고 답한다.
const { execFile } = require('child_process');
const { parse, normalize, displayNumber } = require('./parser');
const { createTimers } = require('./timers');
const { formatDuration, durationToMs, DURATION_SRC } = require('./duration');
const geo = require('../window/geometry');

const EXEC_ORIGINS = new Set(['user_voice', 'user_chat']);
const REQUEST_ORIGINS = new Set(['user_voice', 'user_chat', 'ui']); // command.request(버튼 등 구조화 요청)
const PENDING_TTL_MS = 60_000;
const RECENT_TTL_MS = 10 * 60_000;
const QUESTION_WINDOW_MS = 90_000;
const LOCK_COMMAND = { file: 'rundll32.exe', args: ['user32.dll,LockWorkStation'] };

const YES_RE = /^(?:응|어|엉|웅|그래|그래줘|네|예|넹|ㅇㅇ|좋아|맞아|해줘|잠가|잠가줘|잠궈|잠궈줘|부탁해|ok|오케이|그렇게해|그렇게해줘)$/;
// 자연스러운 "응 + 동사" 대답(재검증 01 #1·#5·#6): 앞의 긍정어를 떼고 남은 말이 그 확인의 동사이면 "예"
const YES_LEAD_RE = /^(?:응|어|엉|웅|그래|네|예|넹|ㅇㅇ|좋아|맞아|오케이|ok|그럼|당연하지|물론이지)+/;
const FORGET_VERB_RE = /^(?:그거|그것|그걸|이거|이걸|그것도|그건)?(?:다|전부|모두)?(?:잊어|잊어버려|지워|삭제|삭제해|없애)?(?:줘|줘요|주세요|주라|버려|해|해줘|라|요)?$/;
const LOCK_VERB_RE = /^(?:컴퓨터|화면|피씨)?(?:좀)?(?:잠가|잠궈|잠그자|잠가버려|잠궈버려|잠금해|해|해줘|부탁해)?(?:줘|줘요|주세요|주라|요)?$/;
function yesWith(c, verbRe) {
  const m = c.match(YES_LEAD_RE);
  if (!m) return false;
  return verbRe.test(c.slice(m[0].length));
}
const SCREEN_TALK_RE = /화면|저거\s*봤|이거\s*봤|방금\s*뭐였|뭐\s*나와|뭐가\s*보여|지금\s*뭐\s*보여/;
const CONFIRM_WORD_RE = /^(?:응|어|네|예|아니|아니야|취소|음글쎄|글쎄|그래|좋아|ㅇㅇ|ㄴㄴ)$/;
// 기억할 내용 뒤 군말 정리: "나 다음 주에 시험 있는데 그거 좀" → "나 다음 주에 시험 있어"(2회차 #7)
function tidyMemory(t) {
  let x = String(t || '').trim();
  if (!x) return '';
  for (let i = 0; i < 3; i++) {
    const y = x.replace(/[\s,]*(?:그거|그것|이거|이것|그걸|이걸|저거)?\s*(?:좀|한번|꼭|잘|제발)?\s*$/, '').trim();
    if (y === x || !y) break;
    x = y;
  }
  x = x.replace(/있는데$/, '있어').replace(/없는데$/, '없어').replace(/(\S)인데$/, '$1이야').replace(/했는데$/, '했어').replace(/하는데$/, '해');
  return x;
}
// 명령 문장처럼 끝나는 짧은 말(실패한 명령 등)은 넘길 "질문"으로 쓰지 않는다(재검증 01 #15·#20)
// K1: 끝말만 보지 않는다. 지식·작업 질문("~방법 알려줘", "설명해줘", "코드 짜줘")은 질문으로 쓰고,
// 프로그램 명령에 쓰는 낱말이 들어간 짧은 부탁만 명령 문장으로 본다.
const KNOWLEDGE_RE = /(방법|어떻게|왜|무엇|뭔지|뭐야|뭐지|설명|알려|차이|예시|예제|코드|함수|오류|에러|추천|번역|요약|정리해\s*줘|만들어|짜\s*줘|계산|풀어|고쳐\s*줘|비교)/;
const COMMAND_WORD_RE = /(모니터|창에|창 위|앉아|기대|숨어|나와|비켜|돌아다|거기 있어|일어나|타이머|잠가|잠궈|기억해|잊어|지워|목소리|음성|마이크|화면 같이|화면 그만|설정|집중|크게|작게|작아|커져|볼륨|조용히)/;
function commandish(t) {
  const x = String(t || '').trim();
  if (!x) return false;
  try { if (parse(x)) return true; } catch { /* 해석 실패는 아래 규칙으로 */ }
  if (KNOWLEDGE_RE.test(x) && !COMMAND_WORD_RE.test(x)) return false;
  return x.length < 30 && COMMAND_WORD_RE.test(x) && /(?:줘|줘요|죠|조|줄래|주세요|해줘|잊어|기억해|지워|잠가|가자|하자|봐)\s*[.?!~]*$/.test(x);
}
const NO_RE = /^(?:아니|아니야|아냐|아뇨|아니요|ㄴㄴ|싫어|됐어|괜찮아|안해|하지마|취소|취소해|그만|그만해|아니됐어|안돼|잠그지마)$/;
const CANCEL_RE = /^(?:취소|취소해|취소해줘|됐어|아니야|아냐|아니|괜찮아|그만|그만해|안해|안할래|됐어요|아니됐어|ㄴㄴ)$/;

function defaultLockExecutor() {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') { reject(new Error('Windows에서만 화면을 잠글 수 있어요')); return; }
    execFile(LOCK_COMMAND.file, LOCK_COMMAND.args, { windowsHide: true }, (err) => (err ? reject(err) : resolve(true)));
  });
}

const ok = (message) => ({ ok: true, message });
const bad = (message) => ({ ok: false, message: `[감정:regret] ${message}` });
const notReady = (feature) => ({ ok: false, message: `[감정:regret] ${feature} 기능은 아직 준비되지 않았어.` });

// 다른 팀 함수 결과: undefined | {ok, message} | Promise
async function relay(res, okMessage) {
  const r = await res;
  if (r && r.ok === false) return bad(r.message || '잘 안 됐어.');
  return ok(okMessage);
}

function compact(s) { return String(s || '').toLowerCase().replace(/\s+/g, ''); }
function shortTitle(t) { const s = String(t || '').trim(); return s.length > 24 ? `${s.slice(0, 23)}…` : s; }

function init(ctx, deps = {}) {
  const { bus, settings } = ctx;
  const mods = () => ctx.modules || {};
  const now = deps.now || Date.now;
  const st = deps.setTimeout || setTimeout;
  const lockExecutor = deps.lockExecutor || defaultLockExecutor;
  const pendingTtl = deps.pendingTtlMs || PENDING_TTL_MS;

  let pending = null;           // { kind, data, expiresAt }
  const recent = [];            // 명령이 아닌 최근 대화 { role, text, ts }
  let lastAssistant = null;     // { text, ts }

  const names = () => [settings.get('character.name')].filter(Boolean);
  const winMod = () => mods().window || null;
  const placement = () => (winMod() && winMod().placement) || null;
  const tracker = () => (winMod() && winMod().tracker) || null;

  function pushRecent(role, text) {
    recent.push({ role, text: String(text), ts: now() });
    while (recent.length > 24) recent.shift();
  }
  function lastUserRequest({ question = false } = {}) {
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      if (now() - r.ts > RECENT_TTL_MS) break;
      if (r.role === 'user') {
        if (question && commandish(r.text)) continue;
        return r.text;
      }
    }
    return null;
  }
  // "그거/이거 잊어줘"의 대상: 방금 기억한 항목 → 바로 앞 사용자 말(2분 안) → 없으면 되묻기
  let lastRemembered = null; // { text, ts }
  let lastForgetAt = 0;       // 잊기를 마친 때: 그 전 말은 "이건 잊어줘"의 대상으로 다시 쓰지 않는다(2회차 #11)
  function demonstrativeTarget() {
    if (lastRemembered && now() - lastRemembered.ts <= RECENT_TTL_MS) return lastRemembered.text;
    const r = recent[recent.length - 1];
    if (r && r.role === 'user' && now() - r.ts <= 120_000 && r.ts > lastForgetAt && !commandish(r.text)) return r.text;
    return null;
  }

  // 넘기기·질문 정리에 쓸 "질문": 1분 안의 사용자 말 중 실제 질문·할 일처럼 보이는 것만(2회차 #3, 04 R1).
  // 명령·잡담·감탄·캐릭터/화면/기능에 대한 질문은 쓰지 않는다. 없으면 null → "어떤 질문을 정리할까?"
  const HANDOFF_WINDOW_MS = 60_000;
  const TASK_RE = /(?:어떻게|왜|방법|모르겠|안\s*돼|안되|오류|에러|버그|만들|짜\s*줘|짜야|코드|함수|스크립트|엑셀|수식|매크로|파이썬|자바|sql|번역|요약|작성|써야|추천|비교|계산|설치|설정하|고치|해결|공부|과제|숙제|계획|정리해야|알고\s*싶|궁금|뭐가\s*좋|뭘\s*써야|차이)/i;
  const META_RE = /(?:^|\s)(?:너|넌|너는|니가|네가|히요리)(?:\s|$)|화면|저거\s*봤|이거\s*봤|방금\s*뭐였|뭐\s*나와|뭐가\s*보여|뭐\s*보여|보이는\s*거|기능\s*있|할\s*수\s*있어|할수있어|귀엽|귀여워|잘했|고마워|ㅋㅋ|ㅎㅎ|심심|배고|졸려|피곤|손가락|아파$/;
  function handoffQuestion() {
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      if (now() - r.ts > HANDOFF_WINDOW_MS) break;
      if (r.role !== 'user') continue;
      const t = String(r.text || '').trim();
      if (commandish(t) || META_RE.test(t)) continue;
      if (TASK_RE.test(t) && t.length >= 8) return t;
      if (/[?？]\s*$/.test(t) && t.length >= 12) return t;
    }
    return null;
  }
  // 어려운 부탁 넘기기에 담을 최근 대화. 기억 모듈의 것을 우선 써서 "잊어줘"로 가린 내용이 새지 않게 한다.
  async function recentTurns() {
    const mem = mods().memory;
    if (mem && mem.getContext) {
      try {
        const c = await mem.getContext({ query: '', maxChars: 4000 });
        if (c && Array.isArray(c.recentTurns)) return dropCommandTurns(c.recentTurns).slice(-12).map((r) => ({ role: r.role, text: r.text }));
      } catch { /* 아래 임시 목록 사용 */ }
    }
    return dropCommandTurns(recent.filter((r) => now() - r.ts <= RECENT_TTL_MS * 3)).slice(-12).map((r) => ({ role: r.role, text: r.text }));
  }
  // 명령 문장과 바로 이어진 캐릭터의 명령 답(잠금·크기·음량 확인 등)은 넘기기 맥락에서 뺀다(2회차 #5)
  function dropCommandTurns(turns) {
    const out = [];
    let skipReply = false;
    for (const t of turns || []) {
      if (!t || !t.text) continue;
      if (t.kind === 'command') { skipReply = t.role === 'user'; continue; }
      if (t.role === 'user') {
        // 명령·확인 대답·화면 대화(화면에 뭐 있어?, 저거 봤어?)와 바로 이은 답은 넘기기 맥락에서 뺀다(PM-A J2)
        let cmd = commandish(t.text) || CONFIRM_WORD_RE.test(String(t.text).replace(/[\s.,!?]+/g, '')) || SCREEN_TALK_RE.test(t.text);
        if (!cmd) { try { cmd = !!parse(t.text, { names: names() }); } catch { cmd = false; } }
        skipReply = cmd;
        if (cmd) continue;
      } else if (skipReply) { skipReply = false; continue; }
      out.push(t);
    }
    return out;
  }

  if (bus && bus.on) {
    bus.on('chat.message', (ev) => {
      if (ev.role !== 'assistant' || !ev.text) return;
      if (ev.kind === 'command' || ev.kind === 'system') return;
      lastAssistant = { text: String(ev.text), ts: now() };
      pushRecent('assistant', ev.text);
    });
  }

  // ───── 타이머 ─────
  const timers = createTimers({
    now,
    setTimeout: st,
    clearTimeout: deps.clearTimeout || clearTimeout,
    onFire: (t) => {
      bus.emitEvent('timer.alert', { id: t.id, label: t.text, ms: t.ms });
      bus.emitEvent('char.motion', { tag: 'wave', priority: 3 });
      announce(`[감정:joy] ${t.text} 지났어!`);
    },
  });

  // 대화 중이면 잠시 기다렸다가 말한다(진행 중 답변을 끊지 않도록, 최대 20초)
  function announce(text, waited = 0) {
    const conv = mods().conversation;
    if (conv && conv.deliverSystemReply) {
      if (conv.isBusy && conv.isBusy() && waited < 20_000) {
        st(() => announce(text, waited + 1000), 1000);
        return;
      }
      try { conv.deliverSystemReply(text); return; } catch (err) { console.error('[commands] 알림 전달 실패', err); }
    }
    bus.emitEvent('chat.message', { role: 'assistant', text: text.replace(/\[[^\]]*\]/g, '').trim(), kind: 'system' });
  }

  // ───── 화면·창 정보 ─────
  function displays() {
    const w = winMod();
    if (w && w.getDisplays) { try { return w.getDisplays(); } catch { /* 아래 */ } }
    const s = mods().screen;
    if (s && s.listDisplays) { try { return s.listDisplays(); } catch { /* 없음 */ } }
    return null;
  }
  function charRect() {
    const w = winMod();
    try { if (w && w.state) return w.state().bounds || null; } catch { /* 없음 */ }
    return null;
  }
  function listWindows() {
    const t = tracker();
    if (!t || !t.listWindows) return null;
    try { return t.listWindows({ includeMinimized: false }).filter((x) => x.rect && !x.minimized); } catch { return null; }
  }

  // ───── 실행기 ─────
  const EXEC = {
    'tts.stop': () => { bus.emitEvent('tts.stop', { reason: 'stop-command' }); return { ok: true, message: null }; },

    'window.stepAside': async () => {
      const p = placement();
      if (!p || !p.stepAside) return notReady('자리 옮기기');
      const r = await p.stepAside();
      if (r && r.ok === false) return bad(r.message || '비키지 못했어.');
      return ok(`[동작:nod] ${(r && r.message) || '비켰어.'}`);
    },

    'window.moveTo': async (args) => {
      const p = placement();
      if (!p || !p.moveTo) return notReady('자리 옮기기');
      if (!args.corner) {
        setPending('moveSide', { vertical: args.vertical || 'top', display: args.display });
        return ok('[동작:tilt] 왼쪽이랑 오른쪽 중에 어디로 갈까?');
      }
      const opts = { corner: args.corner };
      if (args.display != null) {
        const ds = displays();
        if (!ds) return notReady('모니터 선택');
        if (args.display < 1 || args.display > ds.length) return bad(`${args.display}번 모니터는 없어. 지금은 ${ds.length}개야.`);
        opts.displayIndex = args.display - 1;
      }
      const label = { 'bottom-right': '오른쪽 아래', 'bottom-left': '왼쪽 아래', 'top-right': '오른쪽 위', 'top-left': '왼쪽 위', center: '가운데' }[args.corner];
      return relay(p.moveTo(opts), `[동작:nod] ${label}로 갈게.`);
    },

    'window.goToDisplay': async (args) => {
      const p = placement();
      if (!p || !p.goToDisplay) return notReady('모니터 이동');
      const ds = displays();
      if (!ds) return notReady('모니터 이동');
      if (ds.length < 2) return bad('모니터가 하나뿐이라 옮겨 갈 곳이 없어.');
      let idx = null;
      if (args.display === 'primary') idx = Math.max(0, ds.findIndex((d) => d.primary));
      else if (args.display === 'other') {
        if (ds.length > 2) { setPending('display', { action: 'goToDisplay' }); return ok(`[동작:tilt] 몇 번 모니터로 갈까? 1번부터 ${ds.length}번까지 있어.${primaryNote(ds)}`); }
        const st0 = winMod().state ? winMod().state() : null;
        const curId = st0 && st0.displayId;
        idx = ds.findIndex((d) => d.id !== curId);
      } else idx = Number(args.display) - 1;
      if (!(idx >= 0 && idx < ds.length)) return bad(`${args.display}번 모니터는 없어. 지금은 ${ds.length}개야.`);
      { // 이미 그 모니터에 있으면 그렇게 말한다(재검증 01 #19)
        let st1 = null;
        try { st1 = winMod().state ? winMod().state() : null; } catch { st1 = null; }
        if (st1 && st1.displayId != null && ds[idx].id === st1.displayId) return ok(`[동작:nod] 나 지금 ${idx + 1}번 모니터에 있어.`);
      }
      // 창 팀 placement.goToDisplay는 0부터 세는 번호를 받는다(displays[n])
      let fsNote = '';
      try { if (winMod().fullscreenOnDisplay && winMod().fullscreenOnDisplay(ds[idx].id)) fsNote = ' 그런데 거기는 지금 전체화면이라 가면 숨어 있을게.'; } catch { /* 확인 실패는 무시 */ }
      return relay(p.goToDisplay(idx), `[동작:nod] ${idx + 1}번 모니터로 갈게.${fsNote}`);
    },

    'window.stopRoam': async () => {
      const p = placement();
      if (p && p.stopRoam) return relay(p.stopRoam(), '[동작:nod] 알았어, 여기 가만히 있을게.');
      if (!winMod()) return notReady('돌아다니기');
      settings.set('window.roam', false);
      return ok('[동작:nod] 알았어, 여기 가만히 있을게.');
    },

    'window.startRoam': async () => {
      const p = placement();
      if (p && p.startRoam) return relay(p.startRoam(), '[감정:joy] 신난다, 가끔 돌아다닐게.');
      if (!winMod()) return notReady('돌아다니기');
      settings.set('window.roam', true);
      return ok('[감정:joy] 신난다, 가끔 돌아다닐게.');
    },

    'window.scale': async (args) => {
      if (!winMod()) return notReady('크기 조절');
      const cur = Number(settings.get('window.scale')) || 1;
      const dir = args.dir === 'down' ? 'down' : 'up';
      const { next, undo } = nextScale(cur, dir);
      if (next === cur) return ok(dir === 'down' ? '[동작:tilt] 이보다 더 작아질 수는 없어.' : '[동작:tilt] 이보다 더 커질 수는 없어.');
      if (!undo) scaleSteps.push({ dir, from: cur, to: next });
      const p = placement();
      if (p && p.setScale) return relay(p.setScale(next), `[동작:nod] ${args.dir === 'down' ? '조금 작아졌어' : '조금 커졌어'}. (${Math.round(next * 100)}%)`);
      settings.set('window.scale', next);
      return ok(`[동작:nod] ${args.dir === 'down' ? '조금 작아졌어' : '조금 커졌어'}. (${Math.round(next * 100)}%)`);
    },

    'window.hide': async () => {
      const p = placement();
      const msg = '[감정:joy] 잠깐 숨을게. "다시 나와"라고 부르면 나올게.';
      if (p && p.hide) return relay(p.hide(), msg);
      if (!winMod()) return notReady('숨기');
      settings.set('window.hidden', true);
      return ok(msg);
    },

    'window.show': async () => {
      const p = placement();
      const msg = '[감정:joy][동작:wave] 짠, 다시 나왔어!';
      if (!p || !p.show) {
        if (!winMod()) return notReady('다시 나오기');
        settings.set('window.hidden', false);
      } else {
        const r = await p.show();
        if (r && r.ok === false) return bad(r.message || '나오지 못했어.');
      }
      // 사용자 숨김을 풀어도 전체화면 등 다른 이유로 계속 안 보이면 그대로 말한다(PM-A D10)
      const still = otherHideReasons();
      if (still.includes('fullscreen')) {
        return ok('[감정:worry] 지금은 전체화면이라 숨어 있어. 전체화면이 끝나면 나올게. 전체화면 중에도 보이게 하려면 설정에서 바꿀 수 있어.');
      }
      if (still.length) return ok('[감정:worry] 지금은 다른 이유로 숨어 있어서 바로 나올 수가 없어. 조금 뒤에 다시 불러 줘.');
      return ok(msg);
    },

    'window.sit': async (args = {}) => {
      const p = placement();
      if (!p || !p.sitOn) return notReady('앉기');
      // 이미 앉아 있으면 그대로 있는다("지금 거기에 앉아 있어" — 2026-11-11 입회 검증)
      const cur = placeState();
      if (cur && !cur.busy && cur.pose === 'sit' && cur.target != null) return ok('[동작:nod] 응, 여기 앉아 있을게.');
      // 바닥에 앉아 있어도 "창 위에 앉아"처럼 창을 분명히 말하면 창을 고른다(PM-A J1)
      if (cur && !cur.busy && cur.pose === 'sitFloor' && !args.onWindow) return ok('[동작:nod] 응, 여기 바닥에 앉아 있을게.');
      const wins = listWindows();
      if (!wins) return notReady('창 찾기');
      const me = charRect();
      if (args.onWindow && p.sitFloor) {
        const seat = seatCandidates(wins);
        const target = seat.near || seat.behind;
        if (target) return sitOnOrFloor(p, target);
        if (cur && cur.pose === 'sitFloor') return ok('[동작:tilt] 올라가 앉을 만한 창이 안 보여. 그냥 여기 바닥에 앉아 있을게.');
        return relay(p.sitFloor(), '[동작:tilt] 올라가 앉을 만한 창이 안 보여. 대신 여기 바닥에 앉을게.');
      }
      if (!p.sitFloor) {
        // 바닥 앉기가 없는 창 모듈(이전 방식): 아래 창 → 가까운 창
        const target = pickSeat(wins, me);
        if (!target) return bad('앉을 수 있는 창이 안 보여. 창이 하나 열려 있으면 그 위에 앉을 수 있어.');
        const r = await p.sitOn(target.hwnd);
        if (r && r.ok === false) return bad(r.message || '앉지 못했어.');
        return ok(`[동작:nod] "${shortTitle(target.title)}" 창 위에 앉아 있을게.`);
      }
      // 2026-11-11 사용자 결정(입회 검증): (a) 발 바로 앞 높이에 위 가장자리가 있는 창 → 바로 앉기
      // (b) 캐릭터가 앞에 서 있는, 위에 앉을 수 있는 창 → 바닥/창 중 묻기  (c) 그 밖(최대화 창 등) → 바로 바닥
      const seat = seatCandidates(wins);
      if (seat.near) return sitOnOrFloor(p, seat.near);
      if (seat.behind && (!cur || cur.pose === 'stand' || cur.pose === 'sitFloor')) {
        setPending('sitWhere', { hwnd: seat.behind.hwnd, title: seat.behind.title });
        return ok(`[동작:tilt] 바닥에 앉을까, 이 창("${shortTitle(seat.behind.title)}") 위에 앉을까?`);
      }
      return relay(p.sitFloor(), '[동작:nod] 여기 바닥에 앉을게.');
    },

    // "일어나", "일어나줘", "그만 앉아": 앉은 자리(창 위·바닥)에서 일어나 바닥에 선다(재검증 F4)
    'window.standUp': async () => {
      const p = placement();
      if (!p || !p.standUp) return notReady('일어서기');
      const cur = placeState();
      if (cur && !cur.busy && cur.pose === 'stand') return ok('[동작:nod] 나 지금 서 있어.');
      return relay(p.standUp(), '[동작:nod] 영차, 일어났어.');
    },

    // "바닥으로 내려와", "내려와", "바닥에 앉아 있어": 창 위에 있었으면 내려와서 바닥(작업 표시줄 위)에 앉는다
    'window.sitFloor': async () => {
      const p = placement();
      if (!p || !p.sitFloor) return notReady('바닥에 앉기');
      const cur = placeState();
      if (cur && !cur.busy && cur.pose === 'sitFloor') return ok('[동작:nod] 응, 바닥에 앉아 있을게.');
      const from = cur && (cur.pose === 'sit' || cur.pose === 'lean');
      return relay(p.sitFloor(), from ? '[동작:nod] 내려와서 바닥에 앉았어.' : '[동작:nod] 여기 바닥에 앉아 있을게.');
    },

    'window.lean': async (args) => {
      const p = placement();
      if (!p || !p.leanOn) return notReady('기대기');
      const all = listWindows();
      if (!all) return notReady('창 찾기');
      if (!all.length) return bad('기댈 창이 안 보여.');
      if (args.title) {
        const hits = titleHits(args.title, all);
        if (hits.length && hits.every(fillsScreen)) return bad(`"${shortTitle(hits[0].title)}" 창은 화면을 꽉 채우고 있어서 옆에 기댈 자리가 없어.`);
        return leanByTitle(args.title, all.filter((w) => !fillsScreen(w)));
      }
      // 최대화·전체화면 창은 옆면이 화면 가장자리라 기댈 수 없다(PM-A J3)
      const wins = all.filter((w) => !fillsScreen(w));
      if (!wins.length) return bad('기댈 창이 근처에 없어. 기댈 창 옆으로 데려다 줄래?');
      const me = charRect();
      const near = me ? wins.filter((w) => isNextTo(w.rect, me)) : [];
      let target = null;
      if (args.nearest && me) {
        // "옆 창에 기대 줄래?": 묻지 않고 캐릭터 가운데에서 옆면이 가장 가까운 창
        const cx = me.x + me.width / 2;
        const edge = (w) => Math.min(Math.abs(w.rect.x - cx), Math.abs(w.rect.x + w.rect.width - cx));
        target = [...(near.length ? near : wins)].sort((a, b) => edge(a) - edge(b))[0];
        return leanOn(target);
      }
      if (near.length === 1) target = near[0];
      else if (near.length === 0) {
        // 바로 옆 창이 없으면 맨 앞 창이 아니라, 가까이 있고 기댈 수 있는 창(최대화·화면 꽉 채움 제외, 팔꿈치 높이에 옆면이 있음) — 2회차 R2-2
        target = nearestLeanable(wins, me);
        if (!target) return bad('기댈 창이 근처에 없어. 기댈 창 옆으로 데려다 줄래?');
      }
      else {
        setPending('leanTitle', {});
        const names2 = near.slice(0, 3).map((w) => `"${shortTitle(w.title)}"`).join(', ');
        return ok(`[동작:tilt] 어느 창에 기댈까? 창 제목을 말해 줘. (${names2})`);
      }
      return leanOn(target);
    },

    'settings.focus': async (args) => {
      settings.set('focusMode', !!args.on);
      return ok(args.on ? '[동작:nod] 집중 모드 켰어. 먼저 말 걸지 않고 조용히 있을게.' : '[감정:joy] 집중 모드 껐어. 수고했어!');
    },

    'voice.output': async (args) => {
      settings.set('voice.outputEnabled', !!args.on);
      return ok(args.on ? '[감정:joy] 목소리 다시 켰어!' : '[동작:nod] 목소리 껐어. 이제 글로만 대답할게.');
    },

    'voice.volumeDown': async () => adjustVolume(0.7),
    'voice.volumeUp': async () => adjustVolume(1.3),

    'mic.set': async (args, c) => {
      if (args.on) {
        if (c && c.origin === 'user_voice') return ok('[동작:nod] 마이크는 이미 켜져 있어.');
        settings.set('mic.enabled', true);
        return ok('[감정:joy] 마이크 켰어. 이제 말로 해도 돼.');
      }
      settings.set('mic.enabled', false);
      const key = settings.get('mic.shortcut');
      return ok(`[동작:nod] 마이크 껐어. 다시 켜려면 마이크 버튼이나 설정${key ? `, ${key}` : ''}을 써 줘.`);
    },

    'screen.start': async (args) => {
      const s = mods().screen;
      if (!s || !s.start) return notReady('화면 같이 보기');
      const ds = displays();
      let displayId;
      if (args.display != null) {
        if (!ds) return notReady('모니터 선택');
        const d = ds[args.display - 1];
        if (!d) return bad(`${args.display}번 모니터는 없어. 지금은 ${ds.length}개야.`);
        displayId = d.id;
      } else if (ds && ds.length > 1) {
        const saved = settings.get('screen.displayId');
        if (saved != null && ds.some((d) => d.id === saved)) displayId = saved;
        else {
          setPending('display', { action: 'screen' });
          return ok(`[동작:tilt] 몇 번 모니터를 같이 볼까? 1번부터 ${ds.length}번까지 있어.${primaryNote(ds)}`);
        }
      } else if (ds && ds.length === 1) displayId = ds[0].id;
      const r = await s.start(displayId != null ? { displayId } : {});
      if (r && r.ok === false) return bad(r.message || '화면을 보지 못했어.');
      const idx = ds ? ds.findIndex((d) => d.id === displayId) : -1;
      return ok(`[감정:joy] 좋아, ${idx >= 0 && ds.length > 1 ? `${idx + 1}번 모니터 ` : ''}화면 같이 볼게!`);
    },

    'screen.stop': async () => {
      const s = mods().screen;
      if (!s || !s.stop) return notReady('화면 같이 보기');
      return relay(s.stop(), '[동작:nod] 화면 그만 볼게.');
    },

    'time.now': async () => {
      const d = new Date(now());
      const h = d.getHours();
      const m = d.getMinutes();
      const ampm = h < 12 ? '오전' : '오후';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return ok(`지금은 ${ampm} ${h12}시${m ? ` ${m}분` : ' 정각'}이야.`);
    },

    'time.date': async () => {
      const d = new Date(now());
      const day = '일월화수목금토'[d.getDay()];
      return ok(`오늘은 ${d.getMonth() + 1}월 ${d.getDate()}일 ${day}요일이야.`);
    },

    'timer.set': async (args) => {
      if (!(args.ms >= 1000)) return bad('몇 분짜리 타이머로 할지 다시 말해 줘.');
      try {
        const t = timers.add(args.ms, args.label);
        return ok(`[감정:joy][동작:nod] ${t.text} 타이머 맞췄어! 끝나면 알려줄게.`);
      } catch (err) {
        return bad(err.message);
      }
    },

    'timer.cancel': async (args) => cancelTimers(args),

    'timer.list': async () => {
      const list = timers.list();
      if (!list.length) return ok('맞춰 둔 타이머가 없어.');
      return ok(list.map((t) => `${t.text} 타이머는 ${formatDuration(t.remainingMs)} 남았어.`).join(' '));
    },

    'system.lock': async () => {
      try {
        await lockExecutor();
        return ok('[동작:wave] 컴퓨터 잠글게. 이따 봐!');
      } catch (err) {
        return bad(`화면을 잠그지 못했어. (${err.message})`);
      }
    },

    'llm.open': async (args) => {
      const h = mods().llm && mods().llm.handoff;
      if (!h || !h.open) return notReady(`${args.name || 'LLM'} 열기`);
      return relay(h.open(args.target), `[감정:joy] ${args.name} 열었어! 로그인돼 있으면 바로 쓸 수 있어.`);
    },

    'llm.solve': async (args) => {
      const h = mods().llm && mods().llm.handoff;
      if (!h || !h.open) return notReady(`${args.name || 'LLM'} 열기`);
      const request = handoffQuestion();
      // LLM 팀 handoff.run(10-LLM연결 §4.8 F6): 앱을 먼저 열고 바로 알린 뒤, 질문 정리·복사가 끝나면 최종 문구.
      // 붙여넣기·전송은 하지 않는다(사용자가 직접).
      if (request && h.run) {
        let r;
        try {
          r = await h.run({
            target: args.target, request, recentTurns: await recentTurns(),
            onOpened: (info) => {
              const m = info && (info.message || (typeof info === 'string' ? info : ''));
              if (m) bus.emitEvent('app.notice', { area: 'commands', kind: 'handoff', message: m });
            },
          });
        } catch (err) { return bad(`${args.name}로 넘기지 못했어. (${err.message})`); }
        if (!r) return bad(`${args.name}로 넘기지 못했어.`);
        const msg = String(r.message || '').trim() || (r.ok ? `${args.name} 열었어.` : `${args.name}를 열지 못했어.`);
        if (r.ok === false) return { ...bad(msg), alwaysDeliver: true };
        return { ...ok(`${r.copied ? '[감정:joy]' : '[감정:worry]'} ${msg}`), alwaysDeliver: true };
      }
      let copied = false;
      let copyErr = null;
      if (request && h.prepare) {
        try {
          const pr = await h.prepare({ request, recentTurns: await recentTurns(), target: args.target });
          copied = !(pr && (pr.ok === false || pr.copied === false));
          if (!copied) copyErr = pr && pr.message;
        } catch (err) { copyErr = err.message; }
      }
      const r = await h.open(args.target);
      if (r && r.ok === false) return bad(`${args.name}를 열지 못했어. ${r.message || ''}`.trim());
      if (copied) return ok(`[감정:joy] ${args.name} 열었어! 질문이랑 맥락을 정리해서 클립보드에 복사해 뒀어. 붙여넣고 보내기만 직접 해 줘. 여기서 같이 해결해보자!`);
      if (copyErr) return ok(`[감정:worry] ${args.name}는 열었는데 질문 복사는 못 했어. (${copyErr})`);
      return ok(`[감정:joy] ${args.name} 열었어! 뭘 물어볼지 말해 주면 "질문 정리해서 복사해줘"로 정리해 줄게.`);
    },

    'llm.prepare': async () => {
      const h = mods().llm && mods().llm.handoff;
      if (!h || !h.prepare) return notReady('질문 정리·복사');
      const request = handoffQuestion();
      if (!request) return ok('[동작:tilt] 어떤 질문을 정리할까? 물어볼 내용을 먼저 말해 줘.');
      // 정리에 몇 초 걸리므로 바로 알린다. 최종 결과는 그사이 사용자가 말했어도 전달(alwaysDeliver)
      bus.emitEvent('app.notice', { area: 'commands', kind: 'handoff', message: '질문 정리하는 중이야, 잠깐만!' });
      const pr = await h.prepare({ request, recentTurns: await recentTurns(), target: settings.get('llm.handoffTarget') });
      if (pr && (pr.ok === false || pr.copied === false)) return { ...bad(`복사하지 못했어. ${pr.message || ''}`.trim()), alwaysDeliver: true };
      return { ...ok('[동작:nod] 질문이랑 맥락을 정리해서 클립보드에 복사했어. 원하는 곳에 붙여넣어 줘.'), alwaysDeliver: true };
    },

    'ui.settings': async () => openPage('general', '[동작:nod] 설정 열었어.', '설정 화면'),
    'memory.list': async () => openPage('memory', '[동작:nod] 기억 목록 열었어. 틀린 건 거기서 고치거나 지울 수 있어.', '기억 관리 화면'),

    'memory.remember': async (args, c) => {
      const mem = mods().memory;
      if (!mem || !mem.remember) return notReady('기억');
      const content = tidyMemory(args.content) || lastUserRequest();
      if (!content) return bad('뭘 기억할지 같이 말해 줘. 예: "내 생일은 3월 2일이야, 기억해줘"');
      let item;
      try { item = await mem.remember(content, { sourceTurnId: c && c.turnId != null ? c.turnId : null }); } catch (err) { return bad(`기억하지 못했어. (${err.message})`); }
      const text = (item && item.text) || content;
      lastRemembered = { text, ts: now() };
      if (item && item.duplicate) return ok(`[동작:nod] 그건 이미 기억하고 있어: "${text}"`);
      const warn = item && item.saved === false ? ' 다만 지금은 파일에 저장하지 못해서 프로그램을 끄면 사라질 수 있어. 설정에서 저장 위치를 확인해 줘.' : '';
      return ok(`[감정:joy][동작:nod] 이렇게 기억했어: "${text}" 틀렸으면 고쳐 줘.${warn}`);
    },

    'memory.forget': async (args) => {
      const mem = mods().memory;
      if (!mem || !mem.forget) return notReady('기억 지우기');
      // "그거/이거 잊어줘"·내용 없음: 오래된 아무 문장이 아니라 방금 기억한 것(또는 바로 앞 말)을 잊는다. 모르면 되묻는다(재검증 01 #2)
      const raw = String(args.content || '').trim();
      const demo = !raw || /^(?:그거|그것|그걸|그건|이거|이것|이걸|이건|저거|저것|방금거|방금것|아까거|아까그거)(?:도|은|는|을|를)?$/.test(raw.replace(/\s+/g, ''));
      const query = demo ? demonstrativeTarget() : raw;
      if (!query) return bad('뭘 잊을지 같이 말해 줘. 예: "내 전화번호는 잊어줘"');
      if (/^(?:응|어|네|예|그래|좋아|맞아)$/.test(query)) return bad('뭘 잊을지 같이 말해 줘. 예: "내 전화번호는 잊어줘"');
      if (lastRemembered && query === lastRemembered.text) lastRemembered = null;
      let r;
      try { r = await mem.forget(query); } catch (err) { return bad(`잊지 못했어. (${err.message})`); }
      // 기억 팀: "응"·"그거"처럼 대상이 없는 말이면 지우지 않고 needClarify → 무엇을 잊을지 묻는다(확인 대기 없음)
      if (r && r.needClarify) return { ...ok('[동작:tilt] 무엇을 잊을까? 예: "내 주소 잊어줘"'), noSave: true };
      // 간접 일치이거나 후보가 많으면 기억 모듈이 지우지 않고 확인을 요청한다(P-01: 관계없는 기억 삭제 방지).
      if (r && r.needConfirm && Array.isArray(r.candidates) && r.candidates.length) {
        setPending('forgetConfirm', { query, candidates: r.candidates.slice(0, 9) });
        if (r.candidates.length === 1) {
          // H3: 후보가 하나면 "응/취소"로만 묻는다.
          return { ...ok(`[동작:tilt] "${r.candidates[0].text}" 이걸 잊으면 될까? "응" 또는 "취소"라고 말해 줘.`), noSave: true };
        }
        const list = r.candidates.slice(0, 9).map((it, i) => `${i + 1}) "${it.text}"`).join(' ');
        return { ...ok(`[동작:tilt] 이걸 잊으면 될까? ${list} — "전부", 번호(예: 1번), "취소" 중에 말해 줘.`), noSave: true };
      }
      return forgetReply(r, query);
    },

  };

  // 잊어줘 결과 안내. 잊은 내용을 담으므로 기억에 저장하지 않는다(noSave).
  function forgetReply(r, query) {
    const deleted = (r && r.deleted) || [];
    lastForgetAt = now();
    if (lastRemembered && (deleted.some((d) => d.text === lastRemembered.text) || query === lastRemembered.text)) lastRemembered = null;
    if (deleted.length) {
      const list = deleted.slice(0, 3).map((d) => `"${d.text}"`).join(', ');
      return { ...ok(`[동작:nod] 잊었어: ${list}${deleted.length > 3 ? ` 외 ${deleted.length - 3}개` : ''}. 앞으로 "${query}" 관련 지난 대화도 쓰지 않을게.`), noSave: true };
    }
    return { ...ok(`[동작:nod] 따로 기억해 둔 건 없었어. 대신 "${query}" 관련 지난 대화는 앞으로 쓰지 않을게.`), noSave: true };
  }

  function openPage(page, msg, feature) {
    if (!bus.listenerCount || bus.listenerCount('ui.openSettings') === 0) return notReady(feature);
    bus.emitEvent('ui.openSettings', { page });
    return ok(msg);
  }

  function adjustVolume(f) {
    const cur = Number(settings.get('voice.volume'));
    const base = Number.isFinite(cur) ? cur : 0.8;
    const next = Math.round(Math.min(1, Math.max(0.1, base * f)) * 100) / 100;
    const off = settings.get('voice.outputEnabled') === false ? ' (지금은 목소리가 꺼져 있어.)' : '';
    if (next === base) return ok(`${f < 1 ? '이미 가장 작은 소리야.' : '이미 가장 큰 소리야.'}${off}`);
    settings.set('voice.volume', next);
    return ok(`[동작:nod] ${f < 1 ? '조금 조용히' : '조금 크게'} 말할게. (음량 ${Math.round(next * 100)}%)${off}`);
  }

  function cancelTimers(args) {
    const list = timers.list();
    if (!list.length) return ok('맞춰 둔 타이머가 없어.');
    let hits;
    if (args.all) hits = list;
    else if (args.ms != null || args.label) hits = timers.find({ ms: args.ms, label: args.label });
    else if (list.length === 1) hits = list;
    else {
      setPending('timerCancel', {});
      return ok(`[동작:tilt] 어떤 타이머를 취소할까? ${list.map((t) => t.text).join(', ')} 중에 말해 줘. 다 취소하려면 "전부"라고 해 줘.`);
    }
    if (!hits.length) return bad('그런 타이머는 없어.');
    for (const t of hits) timers.cancel(t.id);
    return ok(`[동작:nod] ${hits.map((t) => t.text).join(', ')} 타이머 취소했어.`);
  }

  // 캐릭터 아래(가로로 겹치는) 창 중 가장 앞의 것. 없으면 null → 바닥에 앉기(PM-A D6).
  // 바닥 앉기가 없는(placement.sitFloor 없음) 경우에만 가로로 가장 가까운 창으로 간다.
  function pickSeat(wins, me) {
    if (!wins.length) return null;
    if (!me) return null;
    const cx = me.x + me.width / 2;
    const over = wins.filter((w) => w.rect.x <= cx && cx <= w.rect.x + w.rect.width).sort((a, b) => (a.z || 0) - (b.z || 0));
    if (over.length) return over[0];
    const p = placement();
    if (p && p.sitFloor) return null;
    const dist = (w) => Math.min(Math.abs(w.rect.x - cx), Math.abs(w.rect.x + w.rect.width - cx));
    return [...wins].sort((a, b) => dist(a) - dist(b))[0];
  }

  // 앉을 창 후보. 캐릭터 발 위치(state().anchors.feet, 없으면 창 아래 97%) 기준.
  const NEAR_DIP = 40;
  function seatCandidates(wins) {
    const w = winMod();
    let st = null;
    try { st = w && w.state ? w.state() : null; } catch { st = null; }
    const b = st && st.bounds;
    if (!b) return {};
    const a = (st && st.anchors) || {};
    const fx = b.x + (a.feet ? a.feet.x : b.width / 2);
    const fy = b.y + (a.feet ? a.feet.y : b.height * 0.97);
    const seatY = a.seat ? a.seat.y : b.height * 0.62;
    const ds = displays() || [];
    const usable = (x) => x && x.rect && !x.minimized && !x.cloaked && x.visible !== false;
    const covers = (r) => r.x <= fx && fx <= r.x + r.width;
    const sorted = wins.filter(usable).filter((x) => covers(x.rect)).sort((p, q) => (p.z || 0) - (q.z || 0));
    const sittable = (x) => {
      if (x.maximized) return false;
      const r = x.rect;
      const d = ds.find((k) => { const q = k.bounds || k.workArea; return q && fx >= q.x && fx < q.x + q.width && r.y >= q.y && r.y < q.y + q.height; });
      if (!d) return false; // 위 가장자리가 화면 밖
      const wa = d.workArea || d.bounds;
      if (r.width >= wa.width - 2 && r.height >= wa.height - 2) return false; // 화면을 꽉 채운 창
      const top = (d.bounds || wa).y;
      if (r.y - seatY < top - b.height * 0.25) return false; // 앉았을 때 머리가 너무 잘리지 않을 것(창 팀 _sitPos와 같은 기준)
      // 앉을 자리(발 아래 위 가장자리)가 앞 창(최대화 창 등)에 가려져 있으면 보이지 않는 창이므로 후보가 아니다(재검증 F1)
      return geo.topEdgeVisible(wins, x, fx - 30, fx + 30);
    };
    const near = sorted.find((x) => Math.abs(x.rect.y - fy) <= NEAR_DIP && sittable(x)) || null;
    // 캐릭터 몸 앞에 있는 창(창 아래 끝이 발보다 위여도, 몸과 세로로 겹치면 — 재검증 F8)
    const behind = sorted.find((x) => x.rect.y < fy - NEAR_DIP && x.rect.y + x.rect.height > b.y && sittable(x)) || null;
    return { near, behind };
  }

  // 창 위에 앉되, 못 앉으면 이유를 짧게 말하고 바닥에 앉는다(막다른 답 금지)
  async function sitOnOrFloor(p, target) {
    const r = await p.sitOn(target.hwnd);
    if (!r || r.ok !== false) return ok(`[동작:nod] "${shortTitle(target.title)}" 창 위에 앉아 있을게.`);
    // 다른 명령이 이어받아 멈춘 것: 바닥에 앉지도, 실패라고 말하지도 않는다(새 명령이 자기 결과를 말함 — 2회차 R2-1)
    if (r.cancelled) return { ok: true, message: null };
    if (r.lost) {
      // 다가가는 중 창이 내려가거나 닫힘 → 바닥에 앉는다
      const f = await p.sitFloor();
      const what = /닫혔/.test(r.message || '') ? '창이 닫혀서' : '창이 내려가서';
      if (f && f.ok === false && !f.cancelled) return bad(`${what} 앉지 못했어.`);
      return ok(`[동작:nod] ${what} 바닥에 앉았어.`);
    }
    const why = r.message || '앉지 못했어';
    const f = await p.sitFloor();
    if (f && f.ok === false) return bad(`${why}. 바닥에도 앉지 못했어.`);
    return ok(`[동작:nod] ${why.replace(/요$/, '')}. 대신 여기 바닥에 앉을게.`);
  }

  // ───── 모니터 고르기 답 해석 ─────
  // 숫자("2번 화면", "두 번째"), 방향("왼쪽 모니터"), 주 모니터("메인"), 창 이름("클로드가 켜져있는 화면", "크롬 있는 쪽")
  const APP_ALIASES = [
    [/^(?:클로드|claude)/, ['claude']],
    [/^(?:챗지피티|챗gpt|chatgpt|지피티|gpt|쳇지피티)/, ['chatgpt', 'gpt']],
    [/^(?:크롬|chrome)/, ['chrome']],
    [/^(?:엣지|edge)/, ['edge']],
    [/^(?:파일탐색기|탐색기|explorer)/, ['파일탐색기', 'fileexplorer', 'explorer']],
    [/^(?:메모장|notepad)/, ['메모장', 'notepad']],
    [/^(?:디스코드|discord)/, ['discord']],
    [/^(?:유튜브|youtube)/, ['youtube']],
    [/^(?:카톡|카카오톡|kakaotalk)/, ['카카오톡', 'kakaotalk']],
    [/^(?:vs코드|브이에스코드|vscode|visualstudiocode)/, ['visualstudiocode', 'vscode']],
  ];
  const NUM_ANS = /^(?:(\d|[일이삼사오육칠팔구]|첫|한|하나|두|둘|세|셋|네|넷|다섯)(?:번|번째)(?:모니터|화면|디스플레이)?|(\d)(?:모니터|화면|디스플레이)?)(?:으로|로|요|이요|을|를|에서|꺼|거)?(?:가|가줘|봐|봐줘|보자|같이보자|해|해줘)?$/;
  const WIN_ANS = /^(.{1,30}?)(?:이|가|을|를)?(?:켜져있는|켜있는|켜진|떠있는|열려있는|열린|있는|나오는|보이는)(?:화면|모니터|디스플레이|쪽)(?:으로|로|요|이요|을|를)?(?:가|가줘|봐|봐줘|보자|같이보자)?$/;
  function displayIndexOfRect(ds, r) {
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    let i = ds.findIndex((d) => { const q = d.bounds || d.workArea; return q && cx >= q.x && cx < q.x + q.width && cy >= q.y && cy < q.y + q.height; });
    if (i < 0) i = ds.findIndex((d) => { const q = d.bounds || d.workArea; return q && cx >= q.x && cx < q.x + q.width; });
    return i;
  }
  function resolveDisplayAnswer(c, ds) {
    if (!c) return null;
    const m = c.match(NUM_ANS);
    if (m) { const num = displayNumber(m[1] || m[2]); return num ? { num } : null; }
    if (ds.length && /^(?:왼쪽|좌측|왼편|오른쪽|우측|오른편)(?:에있는|의|쪽)?(?:모니터|화면|디스플레이|거|꺼|쪽)?(?:으로|로|요|을|를)?(?:가|가줘|봐|봐줘|보자|같이보자)?$/.test(c)) {
      const order = ds.map((d, i) => [((d.bounds || d.workArea) || { x: 0 }).x, i]).sort((x, y) => x[0] - y[0]);
      const pick = /^(?:왼|좌)/.test(c) ? order[0] : order[order.length - 1];
      return { num: pick[1] + 1 };
    }
    if (ds.length && /^(?:주|메인|기본|본)(?:모니터|화면|디스플레이)(?:으로|로|요|을|를)?(?:가|가줘|봐|봐줘|보자|같이보자)?$/.test(c)) {
      const i = ds.findIndex((d) => d.primary);
      return { num: (i >= 0 ? i : 0) + 1 };
    }
    const w = c.match(WIN_ANS);
    if (w) {
      const name = w[1].replace(/(?:창|앱|프로그램)$/, '');
      const alias = APP_ALIASES.find(([re]) => re.test(name));
      const keys = alias ? alias[1] : [name];
      const label = alias ? name.replace(/(?:이|가)$/, '') : name;
      const wins = (listWindows() || []).filter((x) => x.rect && !x.cloaked);
      const hits = wins.filter((x) => { const t = compact(x.title); return keys.some((k) => t.includes(k)); });
      const idx = [...new Set(hits.map((x) => displayIndexOfRect(ds, x.rect)).filter((i) => i >= 0))].sort((a, b) => a - b);
      if (idx.length === 1) return { num: idx[0] + 1 };
      if (idx.length > 1) return { choices: idx.map((i) => i + 1), label };
      return { notFound: true, label };
    }
    return null;
  }

  // 번호는 창 팀 getDisplays() 순서(Windows 디스플레이 번호). 주 모니터가 몇 번인지 함께 말한다
  function primaryNote(ds) {
    const i = (ds || []).findIndex((d) => d.primary);
    return i >= 0 ? ` 주 모니터는 ${i + 1}번이야.` : '';
  }

  function placeState() {
    const p = placement();
    try { return p && p.getState ? p.getState() : null; } catch { return null; }
  }

  // 음성으로 "기억해"만 들리면(물음표를 Whisper가 자주 뗀다) 저장 요청으로 보지 않는다. 줘·둬·놔가 있을 때만(재검증 02 §5)
  function rememberNotRequested(parsed, origin) {
    if (parsed.intent !== 'memory.remember') return false;
    if (parsed.norm && parsed.norm.question) return true;
    if (origin !== 'user_voice') return false;
    return !/(?:줘|죠|조|둬|놔|주세요|줄래|둘래|놓을래|두자|해두자|해놔|해둬|줄수있어|줄수있니|줄수있을까|주실래|주겠어)(?:요)?$/.test(parsed.norm.compactAll);
  }

  function rawCompact(text) {
    return String(text || '').toLowerCase().replace(/[\s.,!?~…"'？]+/g, '').replace(/잇(어요|어|을래|을게|는)/g, '있$1');
  }
  // 되묻기(모니터 고르기) 답 보강(재검증 02 §3-B F): 하면·가면·안연→화면, 족→쪽, 그럼→크롬, 끝 죠→줘
  function fixFollow(c) {
    return String(c || '').replace(/(번|쪽|메인|오른쪽|왼쪽)(?:하면|가면|아년|안연|아면|안녕|아님)$/, '$1화면')
      .replace(/(?:매일|메일)(?:화면|안녕)$/, '메인화면')
      .replace(/족$/, '쪽').replace(/^그럼(?=있는|켜진|켜져있는)/, '크롬').replace(/(죠|조|져)$/, '줘');
  }

  // 'user' 말고 남은 숨김 이유(전체화면 등). 창 팀 getHideReasons → state().hideReasons 순
  function otherHideReasons() {
    const w = winMod();
    let list = [];
    try {
      if (w && w.getHideReasons) list = w.getHideReasons() || [];
      else if (w && w.state) list = (w.state() || {}).hideReasons || [];
    } catch { list = []; }
    return list.filter((r) => r !== 'user');
  }

  // 크기 단계: 바로 앞 명령의 반대 방향이면 그 전 크기로 정확히 되돌린다(85% → 100%, PM-A D11).
  // 그 밖에는 15%씩, 0.3~3배로 제한. 다른 경로(Ctrl+휠·설정)로 크기가 바뀌었으면 기록을 버린다.
  const scaleSteps = [];
  function nextScale(cur, dir) {
    const top = scaleSteps[scaleSteps.length - 1];
    if (top && top.to !== cur) scaleSteps.length = 0;
    const last = scaleSteps[scaleSteps.length - 1];
    if (last && last.dir !== dir) {
      scaleSteps.pop(); // 남은 기록의 끝(to)은 되돌린 크기(last.from)와 같아 계속 이어진다
      return { next: last.from, undo: true };
    }
    const f = dir === 'down' ? 0.85 : 1.15;
    return { next: Math.round(Math.min(3, Math.max(0.3, cur * f)) * 100) / 100, undo: false };
  }

  // 캐릭터 가운데가 창의 왼쪽·오른쪽 가장자리 근처(캐릭터 폭의 0.75배 안)이고 세로로 겹치면 "옆에 있음"
  function isNextTo(r, me) {
    const cx = me.x + me.width / 2;
    const reach = me.width * 0.75;
    const vOverlap = Math.min(r.y + r.height, me.y + me.height) - Math.max(r.y, me.y) > 0;
    const nearEdge = Math.abs(cx - r.x) <= reach || Math.abs(cx - (r.x + r.width)) <= reach;
    return vOverlap && nearEdge;
  }

  function fillsScreen(w) {
    if (!w || !w.rect) return false;
    if (w.maximized) return true;
    const ds = displays() || [];
    return ds.some((d) => {
      for (const q of [d.workArea, d.bounds]) if (q && geo.coversMonitor(w.rect, q, 2)) return true;
      return false;
    });
  }

  const LEAN_REACH_DIP = 700;
  function nearestLeanable(wins, me) {
    if (!me) return null;
    let st = null;
    try { st = winMod().state ? winMod().state() : null; } catch { st = null; }
    const a = (st && st.anchors) || {};
    const ds = displays() || [];
    const cx = me.x + me.width / 2;
    const fy = me.y + (a.feet ? a.feet.y : me.height * 0.97);
    const ey = me.y + (a.leanElbow ? a.leanElbow.y : me.height * 0.45);
    const d = ds.find((k) => { const q = k.workArea || k.bounds; return q && cx >= q.x && cx < q.x + q.width; });
    const wa = d && (d.workArea || d.bounds);
    // 바닥에 서서 기대므로 팔꿈치 높이 = 바닥에 섰을 때의 팔꿈치
    const groundEy = wa ? ey + ((wa.y + wa.height) - fy) : ey;
    const ok2 = (w) => w.rect && !w.minimized && !w.cloaked && !w.maximized
      && !(wa && w.rect.width >= wa.width - 2 && w.rect.height >= wa.height - 2)
      && groundEy >= w.rect.y + 4 && groundEy <= w.rect.y + w.rect.height - 4;
    const edge = (w) => Math.min(Math.abs(w.rect.x - cx), Math.abs(w.rect.x + w.rect.width - cx));
    const c = wins.filter(ok2).filter((w) => edge(w) <= LEAN_REACH_DIP).sort((p, q) => edge(p) - edge(q));
    return c[0] || null;
  }

  async function leanOn(w) {
    const r = await placement().leanOn(w.hwnd);
    if (r && r.ok === false) return bad(r.message || '기대지 못했어.');
    return ok(`[동작:nod] "${shortTitle(w.title)}" 창에 기댈게.`);
  }

  // 창 제목 찾기: 일부 일치 + 앱 별칭(클로드↔Claude, 지피티/GPT↔ChatGPT, 크롬↔Chrome, 탐색기↔파일 탐색기 — 재검증 01 #8)
  function titleHits(title, wins) {
    const q = compact(title).replace(/(?:창|창문|앱)$/, '');
    if (!q) return [];
    const direct = wins.filter((w) => compact(w.title).includes(q));
    if (direct.length) return direct; // 제목 일부가 그대로 맞으면 그것("메모장 B")
    const alias = APP_ALIASES.find(([re]) => re.test(q));
    if (!alias) return [];
    return wins.filter((w) => { const t = compact(w.title); return alias[1].some((k) => t.includes(k)); });
  }

  function leanByTitle(title, wins) {
    const hits = titleHits(title, wins);
    if (hits.length === 1) return leanOn(hits[0]);
    if (!hits.length) return bad(`"${title}" 제목의 창을 못 찾았어.`);
    setPending('leanTitle', {});
    return ok(`[동작:tilt] "${title}" 창이 여러 개야. 어느 거야? (${hits.slice(0, 3).map((w) => `"${shortTitle(w.title)}"`).join(', ')})`);
  }

  // ───── 되묻기(짧은 후속 답변 처리) ─────
  function setPending(kind, data) { pending = { kind, data, expiresAt: now() + pendingTtl }; }

  async function handlePending(text, n, parsed) {
    const p = pending;
    pending = null;
    const c = n.compactAll;
    if (p.kind === 'forgetConfirm') {
      const mem = mods().memory;
      if (!mem || !mem.forget) return notReady('기억 지우기');
      const { query, candidates } = p.data;
      if (NO_RE.test(c) || CANCEL_RE.test(c)) return { ...ok('[동작:nod] 알았어, 아무것도 지우지 않을게.'), noSave: true };
      let ids = null;
      const demoYes = /^(?:그거|그것|그걸|이거|이걸|그건)/.test(c) && FORGET_VERB_RE.test(c);
      if (YES_RE.test(c) || yesWith(c, FORGET_VERB_RE) || /^(?:전부|다|모두|전체)(?:다)?(?:잊어|잊어줘|지워|지워줘|해|해줘|요)?$/.test(c)) ids = candidates.map((it) => it.id);
      else if (demoYes) {
        // "그거 잊어줘": 후보가 하나면 그것, 여럿이면 어느 것인지 다시 묻는다
        if (candidates.length === 1) ids = [candidates[0].id];
        else {
          setPending('forgetConfirm', { ...p.data, reasked: true });
          return { ...ok('[동작:tilt] 어느 거야? 번호(예: 1번)나 "전부", "취소"로 말해 줘.'), noSave: true };
        }
      } else {
        const nums = [...c.matchAll(/(\d)(?:번)?/g)].map((m) => Number(m[1])).filter((k) => k >= 1 && k <= candidates.length);
        if (nums.length && /^[\d번,와과이랑하고및그리고]+(?:만)?(?:잊어|잊어줘|지워|지워줘|해|해줘|요)?$/.test(c)) ids = [...new Set(nums)].map((k) => candidates[k - 1].id);
      }
      if (!ids) {
        // Q-01: 다른 명령이면 확인을 접고 그 명령을 처리한다. 알아듣지 못한 답에는 한 번만 다시 묻고, 그다음엔 접는다.
        if (parsed || p.data.reasked) return null;
        setPending('forgetConfirm', { ...p.data, reasked: true });
        return { ...ok('[동작:tilt] "전부", 번호(예: 1번), "취소" 중에 말해 줘. 다른 이야기를 하면 아무것도 지우지 않을게.'), noSave: true };
      }
      let r;
      try { r = await mem.forget(query, { confirm: true, ids }); } catch (err) { return bad(`잊지 못했어. (${err.message})`); }
      return forgetReply(r, query);
    }
    if (p.kind === 'sitWhere') {
      const pl = placement();
      if (!pl) return notReady('앉기');
      if (CANCEL_RE.test(c)) return ok('[동작:nod] 알았어, 그대로 있을게.');
      if (c.length <= 30) {
        if (/바닥|밑|아래|내려/.test(c)) return relay(pl.sitFloor(), '[동작:nod] 여기 바닥에 앉을게.');
        if (/창|위|올라/.test(c)) return sitOnOrFloor(pl, { hwnd: p.data.hwnd, title: p.data.title });
        if (/여기|거기|그냥/.test(c)) return relay(pl.sitFloor(), '[동작:nod] 여기 바닥에 앉을게.');
      }
      // 다른 명령이면 접고 그 명령을 처리. 알아듣지 못하면 한 번만 다시 묻는다(Q-01과 같은 규칙)
      if (parsed || p.data.reasked) return null;
      setPending('sitWhere', { ...p.data, reasked: true });
      return ok('[동작:tilt] "바닥" 아니면 "창 위" 중에 말해 줘. 다른 이야기를 하면 그대로 있을게.');
    }
    if (p.kind === 'lockConfirm') {
      if (YES_RE.test(c) || yesWith(c, LOCK_VERB_RE) || (parsed && parsed.intent === 'system.lock')) return EXEC['system.lock']();
      if (NO_RE.test(c) || CANCEL_RE.test(c)) return ok('[동작:nod] 알았어, 안 잠글게.');
      // 다른 명령이면 접는다. 알아듣지 못한 답에는 한 번만 다시 묻는다
      if (parsed || p.data.reasked) return null;
      setPending('lockConfirm', { ...p.data, reasked: true });
      return ok('[동작:tilt] 컴퓨터를 잠글까? "응" 아니면 "아니"로 말해 줘.');
    }
    if (parsed) return null; // 다른 명령이 오면 되묻기는 접고 그 명령을 처리
    if (CANCEL_RE.test(c)) return ok('[동작:nod] 알았어, 안 할게.');
    if (p.kind === 'display') {
      const ds = displays() || [];
      // 되묻기 답은 음성 인식 오인식을 더 고쳐 본다(필러 제거 전 원문: "그럼 있는 족" → 크롬 있는 쪽)
      const a = resolveDisplayAnswer(fixFollow(rawCompact(text)), ds) || resolveDisplayAnswer(fixFollow(c), ds);
      const go = (num) => (p.data.action === 'screen' ? EXEC['screen.start']({ display: num }) : EXEC['window.goToDisplay']({ display: num }));
      if (a && a.num) return go(a.num);
      if (a && a.choices && !p.data.reasked) {
        setPending('display', { ...p.data, reasked: true });
        return ok(`[동작:tilt] ${a.label} 창이 ${a.choices.map((k) => `${k}번`).join(', ')} 모니터에 다 있어. 몇 번으로 할까?`);
      }
      // 알아듣지 못한 답: 한 번만 다시 묻고, 그다음엔 접는다(forgetConfirm과 같은 규칙)
      if (p.data.reasked) return null;
      setPending('display', { ...p.data, reasked: true });
      const why = a && a.notFound ? `${a.label} 창을 못 찾았어. ` : '';
      return ok(`[동작:tilt] ${why}몇 번 모니터인지 숫자(1번~${ds.length || 2}번)나 "왼쪽/오른쪽", 또는 "클로드 켜진 화면"처럼 말해 줘.`);
    }
    if (p.kind === 'moveSide') {
      const h = /오른|우측/.test(c) ? 'right' : (/왼|좌측/.test(c) ? 'left' : null);
      if (!h || c.length > 12) return null;
      return EXEC['window.moveTo']({ corner: `${p.data.vertical}-${h}`, display: p.data.display });
    }
    if (p.kind === 'leanTitle') {
      if (c.length > 40) return null;
      const wins = listWindows();
      if (!wins) return notReady('창 찾기');
      const title = n.raw.replace(/\s*(?:창|창문)?(?:이야|요|에|에다|에 기대줘|말이야)?[.!?]*$/, '').trim();
      if (!title) return null;
      // 제목(별칭 포함)이 맞는 창이 없고 문장처럼 보이면 되묻기를 접고 일반 대화로(재검증 01 #7)
      if (!titleHits(title, wins).length && (c.length > 14 || n.question || /(?:줘|래|요|어|자|까|니|지|야)$/.test(c))) return null;
      return leanByTitle(title, wins);
    }
    if (p.kind === 'timerCancel') {
      if (/^(?:전부|다|모두|전체|다취소|전부취소|모두취소)(?:해|해줘|요)?$/.test(c)) return cancelTimers({ all: true });
      const dm = c.match(new RegExp(`^(${DURATION_SRC})`));
      if (dm) return cancelTimers({ ms: durationToMs(dm[1]) });
      const label = c.replace(/(?:짜리|타이머|요|취소|취소해|취소해줘)+$/, '');
      if (label && label.length <= 12) return cancelTimers({ label });
      return null;
    }
    return null;
  }

  // "앉아 있어"처럼 상태 대답과 모양이 같은 명령: 캐릭터가 방금 질문했다면 대답으로 본다
  function looksLikeAnswer(parsed) {
    if (!['window.sit', 'window.stopRoam', 'window.hide'].includes(parsed.intent)) return false;
    if (!/있어(?:요)?$/.test(parsed.norm.core)) return false;
    // 자리를 가리키는 말(바닥·창·거기·여기·저기)이 있으면 대답이 아니라 자리 지시로 본다("거기 바닥에 앉아 있어")
    if (/바닥|창|거기|여기|저기/.test(parsed.norm.core)) return false;
    return Boolean(lastAssistant && now() - lastAssistant.ts < QUESTION_WINDOW_MS && /\?\s*$/.test(lastAssistant.text.trim()));
  }

  async function execute(intent, args, c = {}) {
    const fn = EXEC[intent];
    if (!fn) return { ok: false, message: '[감정:regret] 그런 명령은 몰라.' };
    try {
      return await fn(args || {}, c);
    } catch (err) {
      console.error(`[commands] ${intent} 실패`, err);
      return bad(`그건 처리하지 못했어. (${err.message})`);
    }
  }

  function done(r) {
    const out = r.message ? { handled: true, ok: r.ok, message: r.message } : { handled: true, ok: r.ok };
    if (r.noSave) out.noSave = true; // 기억에 남기지 않을 답변(예: 잊어줘 확인)
    if (r.alwaysDeliver) out.alwaysDeliver = true; // 오래 걸린 결과: 그사이 사용자가 말해도 전달(대화 조율)
    return out;
  }

  // ───── 대화 조율이 부르는 입구 ─────
  async function tryHandle({ text, origin, turnId } = {}) {
    if (!EXEC_ORIGINS.has(origin)) return { handled: false, refused: true, reason: 'origin' };
    if (origin === 'user_voice' && settings.get('mic.enabled') === false) return { handled: true, ignored: 'mic-off' };
    const n = normalize(text, { names: names() });
    if (!n.core) return { handled: false };

    const parsed = parse(text, { names: names(), memoryParser: mods().memory && mods().memory.parseMemoryIntent });

    if (pending && now() > pending.expiresAt) pending = null;
    if (pending) {
      const r = await handlePending(text, n, parsed);
      if (r) return done(r);
    }

    if (!parsed || looksLikeAnswer(parsed) || rememberNotRequested(parsed, origin)) {
      pushRecent('user', n.raw);
      return { handled: false };
    }
    bus.emitEvent('command.executed', { intent: parsed.intent, origin, turnId });
    if (parsed.needConfirm) {
      setPending('lockConfirm', {});
      return { handled: true, ok: true, needConfirm: true, message: '[동작:tilt] 컴퓨터 화면을 잠글까? "응"이라고 하면 잠글게.' };
    }
    const r = await execute(parsed.intent, parsed.args, { origin, turnId, text: n.raw });
    return done(r);
  }

  // 구조화된 명령 요청(설정 화면 버튼 등). 연결 규칙 §3 command.request/command.result
  if (bus && bus.on) {
    bus.on('command.request', async (ev) => {
      const id = ev.id;
      if (!REQUEST_ORIGINS.has(ev.origin)) {
        bus.emitEvent('command.result', { id, ok: false, message: '사용자가 직접 요청한 명령만 실행할 수 있어요.' });
        return;
      }
      if (ev.origin === 'user_voice' && settings.get('mic.enabled') === false) {
        bus.emitEvent('command.result', { id, ok: false, message: '마이크가 꺼져 있어 음성 명령을 실행하지 않았어요.' });
        return;
      }
      const r = await execute(ev.name, ev.args, { origin: ev.origin });
      bus.emitEvent('command.result', { id, ok: r.ok, message: r.message ? r.message.replace(/\[[^\]]*\]/g, '').trim() : '' });
    });
  }

  return {
    tryHandle,
    parse: (text) => parse(text, { names: names(), memoryParser: mods().memory && mods().memory.parseMemoryIntent }),
    execute,
    timers,
    intents: Object.keys(EXEC),
    getPending: () => (pending ? { kind: pending.kind, expiresAt: pending.expiresAt } : null),
  };
}

module.exports = { init, LOCK_COMMAND, defaultLockExecutor };
