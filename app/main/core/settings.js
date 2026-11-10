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
  'voice.volume': 0.8,
  'voice.rate': 1.0,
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
};

const VALIDATORS = {
  'proactive.level': (v) => LEVELS.includes(v),
  'screen.reactLevel': (v) => LEVELS.includes(v),
  'proactive.followUp': (v) => typeof v === 'number' && v >= 0 && v <= 1,
  'voice.volume': (v) => typeof v === 'number' && v >= 0 && v <= 1,
  'voice.rate': (v) => typeof v === 'number' && v >= 0.5 && v <= 2,
  'window.scale': (v) => typeof v === 'number' && v >= 0.3 && v <= 3,
  'llm.chatProvider': (v) => v === 'claude' || v === 'codex',
  'llm.screenProvider': (v) => v === 'claude' || v === 'codex',
  'llm.allowedProviders': (v) => Array.isArray(v) && v.length > 0 && v.every((p) => p === 'claude' || p === 'codex'),
  'llm.handoffTarget': (v) => v === 'chatgpt' || v === 'claude',
  'llm.codexEffort': (v) => ['minimal', 'low', 'medium'].includes(v), // 높은 단계는 사용량이 커서 제외
};

let values = null;
let file = null;
let saveTimer = null;

function load() {
  file = path.join(paths.settingsDir(), 'settings.json');
  store.cleanupTemps(paths.settingsDir());
  const saved = store.readJson(file, {});
  values = { ...DEFAULTS };
  for (const [k, v] of Object.entries(saved)) {
    if (k in DEFAULTS && (!VALIDATORS[k] || VALIDATORS[k](v))) values[k] = v;
  }
  return values;
}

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

module.exports = { load, get, set, all, flush, DEFAULTS, LEVELS };
