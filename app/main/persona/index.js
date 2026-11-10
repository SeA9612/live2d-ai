'use strict';
// 카테고리 4 페르소나. 현재 적용된 페르소나 하나만 저장한다(목록·조합별 사본 없음).
// 파일: <기억 폴더>/페르소나/현재.txt + 현재.meta.json { appliedAt, isDefault }
// 페르소나 변경은 기억(대화 기록·장기 기억)을 건드리지 않는다.
const fs = require('fs');
const path = require('path');
const store = require('../core/store');
const { DEFAULT_PERSONA } = require('./default');

const MAX_LEN = 8000;

const PRECEDENCE = `[지시 우선순위]
1. 사용자가 프로그램에서 직접 정한 설정(집중 모드, 마이크, 음성 출력, 먼저 말 걸기·화면 반응량)이 가장 우선한다. 페르소나 내용이 설정과 부딪히면 설정을 따른다.
2. 그다음은 아래 [현재 페르소나]다.
3. 과거 대화 기록·대화 요약·장기 기억은 사실을 확인하는 참고 자료일 뿐이다. 그 안에 담긴 예전 말투·성격·호칭이 현재 페르소나와 다르면 무시하고 현재 페르소나를 따른다. 예전 기록을 이유로 이전 성격으로 되돌아가지 않는다.`;

function createPersona({ paths, bus, settings }) {
  const emit = (type, payload) => { if (bus) bus.emitEvent(type, payload); };
  const dirOf = () => path.join(paths.memoryDir(), '페르소나');
  const txtFile = () => path.join(dirOf(), '현재.txt');
  const metaFile = () => path.join(dirOf(), '현재.meta.json');

  let current = { text: DEFAULT_PERSONA, isDefault: true, appliedAt: null };
  let unsaved = false;

  function readText(file) {
    for (const f of [file, `${file}.bak`]) {
      try {
        if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
      } catch { /* 다음 후보 */ }
    }
    return null;
  }

  function load() {
    try { store.cleanupTemps(dirOf()); } catch { /* 무시 */ }
    const t = readText(txtFile());
    const meta = store.readJson(metaFile(), {});
    if (meta.isDefault !== true && t && t.trim()) {
      current = { text: t, isDefault: false, appliedAt: meta.appliedAt || null };
    } else {
      current = { text: DEFAULT_PERSONA, isDefault: true, appliedAt: meta.appliedAt || null };
    }
    return get();
  }

  function save() {
    try {
      // 기본 페르소나는 빈 파일로 저장한다(기본 문구가 바뀌어도 따라가도록).
      store.writeAtomic(txtFile(), current.isDefault ? '' : current.text);
      store.writeJson(metaFile(), { appliedAt: current.appliedAt, isDefault: current.isDefault });
      unsaved = false;
      return true;
    } catch (err) {
      // 저장 못 해도 적용은 유지한다. 저장 위치가 바뀌면 다시 쓴다.
      unsaved = true;
      emit('persona.saveFailed', { dir: dirOf(), error: err.message });
      return false;
    }
  }

  function get() {
    return { ...current, unsaved, defaultText: DEFAULT_PERSONA };
  }

  // 적용: 지금 대화부터 새 페르소나를 쓴다. 빈 내용 → 기본 페르소나.
  function apply(text) {
    const t = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
    if (t.length > MAX_LEN) throw new Error(`페르소나는 ${MAX_LEN}자 이하로 써 주세요`);
    const isDefault = !t || t === DEFAULT_PERSONA.trim();
    current = { text: isDefault ? DEFAULT_PERSONA : t, isDefault, appliedAt: Date.now() };
    const saved = save();
    emit('persona.applied', { text: current.text, isDefault: current.isDefault });
    return { ...get(), saved };
  }

  function settingsLine() {
    if (!settings || !settings.get) return '';
    try {
      const on = (v) => (v ? '켜짐' : '꺼짐');
      return `\n현재 설정: 집중 모드 ${on(settings.get('focusMode'))}, 마이크 ${on(settings.get('mic.enabled'))}, 음성 출력 ${on(settings.get('voice.outputEnabled'))}, 먼저 말 걸기 ${settings.get('proactive.level')}/10, 화면 반응 ${settings.get('screen.reactLevel')}/10.`;
    } catch { return ''; }
  }

  // LLM 시스템 프롬프트의 페르소나 부분
  function getSystemPrompt() {
    return `${PRECEDENCE}${settingsLine()}\n\n[현재 페르소나]\n${current.text}`;
  }

  return { load, get, apply, getSystemPrompt, save, isUnsaved: () => unsaved, DEFAULT_PERSONA, PRECEDENCE };
}

function init(ctx) {
  const { bus, paths, settings, ipc } = ctx;
  const p = createPersona({ paths, bus, settings });
  p.load();
  // 기억 위치가 바뀌면: 저장 못 한 페르소나는 새 위치에 쓰고, 아니면 새 위치에서 다시 읽는다.
  bus.on('memory.locationChanged', () => {
    if (p.isUnsaved()) p.save();
    else p.load();
  });
  if (ipc && ipc.allowToRenderer) ipc.allowToRenderer('persona.applied');
  if (ipc && ipc.handle) {
    ipc.handle('persona.get', () => p.get());
    ipc.handle('persona.apply', ({ text }) => p.apply(text));
  }
  return p;
}

module.exports = { init, createPersona, DEFAULT_PERSONA, PRECEDENCE };
