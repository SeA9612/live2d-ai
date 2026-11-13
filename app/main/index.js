'use strict';
// 프로그램 시작점. 각 팀 모듈은 init(ctx)를 내보내고, 없거나 실패해도 나머지는 계속 동작한다.
const { app } = require('electron');
const bus = require('./core/bus');
const settings = require('./core/settings');
const paths = require('./core/paths');
const ipc = require('./core/ipc');

// 유료 API 경로 차단: 이 프로세스와 자식 프로세스에서 API 키를 쓰지 않는다.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// 순서가 의미 있다: 알림(ui) → 파츠 → 기억/페르소나 → LLM → 음성 → 소리 담당 창 → 화면 → 명령 → 대화 조율 → 자발 발화 → 3D 캐릭터 연결
// Live2D 캐릭터 창('./window')은 더 만들지 않는다. 캐릭터는 MateEngine(3D)이 그리고, 소리는 './audiohost'가 맡는다.
const MODULES = [
  './ui', // 알림 표시: 다른 모듈의 시작 시 알림을 놓치지 않도록 일찍 초기화
  './parts',
  './memory',
  './persona',
  './llm',
  './voice',
  './audiohost', // 보이지 않는 소리 담당 창(마이크·TTS 재생·입 모양 값). 음성 모듈 뒤에 만든다
  './screen',
  './commands',
  './conversation',
  './proactive',
  './avatar3d', // 3D 캐릭터(MateEngine) 연결
  './tray',
];

const ctx = { bus, settings, paths, ipc, modules: {} };

async function start() {
  settings.load();
  ipc.init(ctx);
  for (const m of MODULES) {
    let mod;
    try {
      mod = require(m);
    } catch (err) {
      if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(m.slice(2))) {
        console.warn(`[start] 모듈 없음(건너뜀): ${m}`);
        continue;
      }
      console.error(`[start] ${m} 불러오기 실패`, err);
      bus.emitEvent('app.error', { area: m, message: err.message });
      continue;
    }
    try {
      ctx.modules[m.slice(2)] = (await mod.init(ctx)) || mod;
    } catch (err) {
      console.error(`[start] ${m} 초기화 실패`, err);
      bus.emitEvent('app.error', { area: m, message: err.message });
    }
  }
  bus.emitEvent('app.ready', {});
}

app.on('second-instance', () => bus.emitEvent('app.showRequested', {}));
app.whenReady().then(start);
app.on('window-all-closed', (e) => e.preventDefault && e.preventDefault());
app.on('before-quit', () => {
  bus.emitEvent('app.quitting', {});
  settings.flush();
});

module.exports = { ctx };
