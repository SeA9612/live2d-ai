'use strict';
// 카테고리 10: LLM 연결 모듈 진입점. ctx.modules.llm 으로 다른 팀이 사용한다.
//
// API
//  chat({ system, messages:[{role,content}], images?:[{mime,base64}], signal?, purpose }) → { text, provider, model, usage? }
//    오류: Error.kind ∈ logged_out | rate_limited | network | timeout | billing_risk | unavailable | cancelled | unknown
//  status({refresh?}) → 서비스별 설치 경로·로그인·사용량·선택 상태
//  handoff.open(target) / handoff.prepare({request, recentTurns}) / handoff.run({target, request, recentTurns})
//
// 원칙: 구독 포함 사용량만. API 키·크레딧·추가 사용량·Fast 등급은 쓰지 않는다. 한도 오류는 재시도하지 않는다.
// 상주 프로세스는 처음 쓸 때 띄우고(app.quitting 에 정리) 자격 증명 파일은 읽지 않는다.
const path = require('path');
const { discoverClaude, discoverCodex, cachedFinder } = require('./discover');
const { ClaudeProvider } = require('./claude');
const { CodexProvider } = require('./codex');
const { createRouter, DEFAULTS: ROUTE_DEFAULTS } = require('./router');
const { createDevLog, SOFT_WEEKLY_PCT, SOFT_WINDOW_PCT } = require('./usage');
const { createHandoff } = require('../handoff');

const SETTING_DEFAULTS = {
  ...ROUTE_DEFAULTS,
  'llm.claudeModel': 'haiku',
  'llm.codexModel': 'gpt-6-luna',
  'llm.codexEffort': 'low',
  'llm.handoffTarget': 'chatgpt',
};

function getter(settings, key) {
  return () => {
    let v;
    try { v = settings && settings.get ? settings.get(key) : undefined; } catch { v = undefined; }
    return v === undefined || v === null || v === '' ? SETTING_DEFAULTS[key] : v;
  };
}

function quote(p) { return /\s/.test(p) ? `"${p}"` : p; }

/** 로그인 안내: 사용자가 직접 실행할 명령만 보여 준다. 자격 증명은 다루지 않는다. */
function loginGuide(name, exe) {
  if (name === 'claude') {
    const cmd = exe ? `${quote(exe.path)} auth login` : 'claude auth login';
    return {
      provider: 'claude',
      command: cmd,
      steps: [
        '명령 프롬프트(또는 PowerShell)를 열고 아래 명령을 직접 실행하세요.',
        '브라우저가 열리면 Claude 구독(Pro/Max) 계정으로 로그인하세요. "API 키" 방식은 고르지 마세요(별도 과금).',
        '끝나면 여기서 "다시 확인"을 누르세요.',
        'claude.ai 설정의 "추가 사용량(Extra usage)"은 켜지 마세요. 꺼져 있으면 한도에 닿아도 과금 대신 잠시 멈춥니다.',
      ],
    };
  }
  const cmd = exe ? `${quote(exe.path)} login` : 'codex login';
  return {
    provider: 'codex',
    command: cmd,
    steps: [
      '명령 프롬프트(또는 PowerShell)를 열고 아래 명령을 직접 실행하세요. (Codex/ChatGPT 앱에서 이미 로그인했다면 보통 필요 없습니다)',
      '브라우저에서 ChatGPT 계정으로 로그인하세요. "--with-api-key" 같은 API 키 로그인은 쓰지 마세요(별도 과금).',
      '크레딧은 구매하지 마세요. 크레딧이 있으면 한도 초과분이 크레딧에서 빠질 수 있어, 이 앱은 그때 자동으로 멈춥니다.',
      '끝나면 여기서 "다시 확인"을 누르세요.',
    ],
  };
}

/** 테스트에서도 쓰는 조립 함수 */
function createLlm({ bus, settings, paths, spawnFn, runFn, env, electron, findClaude, findCodex, prewarm, getMemory } = {}) {
  let devlog = null;
  try { devlog = createDevLog(paths && paths.baseDir ? path.join(paths.baseDir(), 'logs') : null); } catch { devlog = createDevLog(null); }
  const emit = (type, payload) => { if (bus && bus.emitEvent) bus.emitEvent(type, payload); };
  const limitText = (provider) => (kind, text) => {
    if (devlog.record(provider, kind, text)) console.warn(`[llm] ${provider} 한도/과금 신호 처음 관찰: ${kind}`);
  };

  const providers = {
    claude: new ClaudeProvider({
      find: findClaude || cachedFinder(() => discoverClaude(env || process.env)),
      getModel: getter(settings, 'llm.claudeModel'),
      spawnFn, runFn, env, prewarm,
      onUsage: () => router.publish('claude'),
      onLimitText: limitText('claude'),
    }),
    codex: new CodexProvider({
      find: findCodex || cachedFinder(() => discoverCodex(env || process.env)),
      getModel: getter(settings, 'llm.codexModel'),
      getEffort: getter(settings, 'llm.codexEffort'),
      spawnFn, env,
      onUsage: () => router.publish('codex'),
      onLimitText: limitText('codex'),
    }),
  };
  const router = createRouter({ providers, settings, emitStatus: (ev) => emit('llm.status', ev) });

  async function chat(opts) {
    return router.chat(opts || {});
  }

  async function status({ refresh = false } = {}) {
    const out = {};
    for (const [name, p] of Object.entries(providers)) {
      try { out[name] = await p.status({ refresh }); } catch (e) { out[name] = { provider: name, error: e.message }; }
      router.publish(name);
    }
    return {
      providers: out,
      selected: {
        chat: router.routeFor('chat')[0] || null,
        screen: router.routeFor('screen')[0] || null,
        allowed: getter(settings, 'llm.allowedProviders')(),
        handoffTarget: getter(settings, 'llm.handoffTarget')(),
      },
      thresholds: { softWeeklyPct: SOFT_WEEKLY_PCT, softWindowPct: SOFT_WINDOW_PCT },
      devLog: devlog.file,
    };
  }

  const handoff = createHandoff({
    chat,
    settings,
    clipboard: electron && electron.clipboard,
    shell: electron && electron.shell,
    runFn,
    getMemory, // 잊은 기억을 걸러 주는 memory.getContext 로 최근 대화를 가져온다(F7)
  });

  function close() { for (const p of Object.values(providers)) p.close(); }

  return {
    chat,
    status,
    handoff,
    loginGuide: (name) => loginGuide(name, providers[name] ? providers[name].exe() : null),
    close,
    providers,
    routeFor: router.routeFor,
  };
}

function init(ctx) {
  const { bus, settings, paths, ipc } = ctx;
  let electron = null;
  try { electron = require('electron'); } catch { /* 테스트 */ }
  const llm = createLlm({ bus, settings, paths, electron, getMemory: () => ctx.modules && ctx.modules.memory });

  if (ipc && ipc.handle) {
    ipc.handle('llm.status', () => llm.status());
    ipc.handle('llm.recheck', () => llm.status({ refresh: true }));
    ipc.handle('llm.loginGuide', ({ provider }) => llm.loginGuide(provider));
    ipc.handle('llm.handoffOpen', ({ target }) => llm.handoff.open(target));
  }
  if (ipc && ipc.allowToRenderer) ipc.allowToRenderer('llm.status');

  bus.on('app.quitting', () => llm.close());
  return llm;
}

module.exports = { init, createLlm, loginGuide, SETTING_DEFAULTS };
