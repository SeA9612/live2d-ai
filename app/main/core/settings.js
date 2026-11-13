'use strict';
// 프로그램 설정. 변경 시 settings.changed 이벤트를 낸다. 페르소나·기억은 여기 두지 않는다.
const path = require('path');
const bus = require('./bus');
const store = require('./store');
const paths = require('./paths');

const LEVELS = [0, 2.5, 5, 7.5, 10];

const DEFAULTS = {
  'mic.enabled': true,
  'mic.deviceId': 'default',
  'mic.shortcut': 'Ctrl+Alt+M',
  'voice.outputEnabled': true,
  'voice.engine': 'winrt_onecore',
  'voice.voiceId': '',
  'voice.fishApiKey': '',             // Fish Audio 무료 음성 키. 설정/ 폴더에만 저장(GitHub 제외)
  'voice.volume': 0.8,
  'voice.rate': 1.0,
  'voice.nearFieldSensitivity': 0.5, // 높을수록 작은 목소리도 사용자 발화로 본다
  'voice.nearFieldCalib': [],         // 사용자 평소 음량(dBFS 숫자만, 최대 30개). 녹음은 저장하지 않음
  'voice.sidecarDir': null,
  'focusMode': false,
  'proactive.level': 5,
  'proactive.followUp': 0.5,
  'screen.reactLevel': 5,
  'screen.displayId': null,
  'window.alwaysOnTop': true,
  'window.clickThrough': false,
  'window.fullscreenHide': true,
  'window.roam': false,
  'window.scale': 1.0,
  'window.bounds': null,
  'window.hidden': false,
  // Codex 주간 사용량이 높아(2026-11-11 측정 93%) 기본 대화는 Claude 구독으로 시작한다.
  'llm.chatProvider': 'claude',
  'llm.screenProvider': 'claude',
  'llm.claudeModel': 'haiku',
  'llm.codexModel': 'gpt-6-luna',
  'llm.codexEffort': 'low',
  'llm.handoffApps': null,
  'llm.allowedProviders': ['codex', 'claude'],
  'llm.handoffTarget': 'chatgpt',
  'parts.appearance': 'hiyori_pro',
  'parts.motionSet': 'hiyori_pro_basic',
  'character.name': '히요리',
  // 캐릭터 표시 방식: live2d(기존 캐릭터 창) / mateengine(3D, docs/설계/01-3D-캐릭터-연결.md)
  'character.display': 'live2d',
};

const VALIDATORS = {
  'proactive.level': (v) => LEVELS.includes(v),
  'screen.reactLevel': (v) => LEVELS.includes(v),
  'proactive.followUp': (v) => typeof v === 'number' && v >= 0 && v <= 1,
  'voice.volume': (v) => typeof v === 'number' && v >= 0 && v <= 1,
  'voice.rate': (v) => typeof v === 'number' && v >= 0.5 && v <= 2,
  'window.scale': (v) => typeof v === 'number' && v >= 0.3 && v <= 3,
  'voice.nearFieldSensitivity': (v) => typeof v === 'number' && v >= 0 && v <= 1,
  'voice.nearFieldCalib': (v) => Array.isArray(v) && v.length <= 30 && v.every((x) => Number.isFinite(x) && x >= -90 && x <= 0),
  'voice.fishApiKey': (v) => typeof v === 'string' && v.length <= 200,
  'voice.sidecarDir': (v) => v === null || typeof v === 'string',
  'llm.chatProvider': (v) => v === 'claude' || v === 'codex',
  'llm.screenProvider': (v) => v === 'claude' || v === 'codex',
  'llm.allowedProviders': (v) => Array.isArray(v) && v.length > 0 && v.every((p) => p === 'claude' || p === 'codex'),
  'llm.handoffTarget': (v) => v === 'chatgpt' || v === 'claude',
  'llm.codexEffort': (v) => ['minimal', 'low', 'medium'].includes(v), // 높은 단계는 사용량이 커서 제외
  'character.display': (v) => v === 'live2d' || v === 'mateengine',
};

let values = null;
let file = null;
let saveTimer = null;
let loadProblem = null; // 시작할 때 사용자에게 알릴 설정 문제

const fs = require('fs');

function load() {
  file = path.join(paths.settingsDir(), 'settings.json');
  store.cleanupTemps(paths.settingsDir());
  const CORRUPT = Symbol('corrupt');
  const existed = fs.existsSync(file) || fs.existsSync(`${file}.bak`);
  let saved = store.readJson(file, CORRUPT);
  loadProblem = null;
  // null·배열·숫자처럼 JSON이지만 설정 객체가 아닌 내용도 손상으로 본다(M-03).
  if (saved !== CORRUPT && (saved === null || typeof saved !== 'object' || Array.isArray(saved))) saved = CORRUPT;
  if (saved === CORRUPT) {
    saved = {};
    if (existed) {
      // 설정 파일이 있었는데 읽을 수 없음: 사용자가 꺼 둔 마이크·음성이 몰래 켜지지 않도록 끈 상태로 시작한다.
      try { fs.copyFileSync(file, `${file}.corrupt`); } catch { /* 원본 없음 */ }
      saved = { 'mic.enabled': false, 'voice.outputEnabled': false };
      loadProblem = '설정 파일이 손상되어 기본 설정으로 시작했어요. 안전을 위해 마이크와 음성 출력은 꺼 두었어요. 설정에서 다시 켜 주세요.';
    }
  }
  values = { ...DEFAULTS };
  for (const [k, v] of Object.entries(saved)) {
    if (k in DEFAULTS && (!VALIDATORS[k] || VALIDATORS[k](v))) values[k] = v;
  }
  if (loadProblem) scheduleSave();
  return values;
}

function getLoadProblem() { return loadProblem; }

function get(key) {
  if (!values) load();
  return values[key];
}

function all() {
  if (!values) load();
  return { ...values };
}

function set(key, value) {
  if (!values) load();
  if (!(key in DEFAULTS)) throw new Error(`알 수 없는 설정: ${key}`);
  if (VALIDATORS[key] && !VALIDATORS[key](value)) throw new Error(`잘못된 값: ${key}=${value}`);
  if (JSON.stringify(values[key]) === JSON.stringify(value)) return false;
  values[key] = value;
  scheduleSave();
  bus.emitEvent('settings.changed', { key, value });
  return true;
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}

function flush() {
  clearTimeout(saveTimer);
  if (!values || !file) return;
  try {
    store.writeJson(file, values);
  } catch (err) {
    bus.emitEvent('app.error', { area: 'settings', message: `설정 저장 실패: ${err.message}` });
  }
}

module.exports = { load, get, set, all, flush, getLoadProblem, DEFAULTS, LEVELS };
