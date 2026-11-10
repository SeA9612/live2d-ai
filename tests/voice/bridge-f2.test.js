'use strict';
// F2 수정 시험: 근거리 판정 필드, 듣기 상태 이벤트, 음성 보조 폴더 찾기, 안내 중복 방지.
// 가짜 보조 프로세스(메시지 주입)만 쓴다. 실행: node --test tests/voice/
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventEmitter } = require('events');
const { createVoice } = require('../../app/main/voice');
const { resolveVoiceDir } = require('../../app/main/voice/sidecar');
const { nearFieldOf } = require('../../app/main/voice/rules');

function makeBus() {
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  bus.turnSeq = 0; bus.currentTurn = 0; bus.log = [];
  bus.emitEvent = (type, payload = {}) => {
    const ev = { type, ts: Date.now(), ...payload };
    bus.log.push(ev); bus.emit(type, ev); bus.emit('*', ev);
    return ev;
  };
  bus.newTurn = () => (bus.currentTurn = ++bus.turnSeq);
  bus.isStale = (t) => t !== undefined && t !== bus.currentTurn;
  bus.of = (type) => bus.log.filter((e) => e.type === type);
  return bus;
}

// strict: 실제 core/settings처럼 모르는 키는 set에서 예외(키 등록 전 상황 재현)
function makeSettings(bus, init = {}, { strict = false } = {}) {
  const v = {
    'mic.enabled': true, 'mic.deviceId': 'default', 'mic.shortcut': '',
    'voice.outputEnabled': true, 'voice.engine': 'winrt_onecore', 'voice.voiceId': '',
    'voice.volume': 0.8, 'voice.rate': 1.0, 'character.name': '히요리', ...init,
  };
  return {
    get: (k) => v[k],
    set: (k, val) => {
      if (strict && !(k in v)) throw new Error(`알 수 없는 설정: ${k}`);
      if (JSON.stringify(v[k]) === JSON.stringify(val)) return false;
      v[k] = val; bus.emitEvent('settings.changed', { key: k, value: val }); return true;
    },
    _v: v,
  };
}

class FakeSidecar extends EventEmitter {
  constructor() { super(); this.endpoint = { url: 'ws://127.0.0.1:1', token: 't' }; this.restarts = 0; }
  start() {} stop() {} restart() { this.restarts += 1; }
}

class FakeClient extends EventEmitter {
  constructor() { super(); this.ready = true; this.calls = []; this.synthImpl = null; }
  connect() {} close() {}
  async rpc(method, params) {
    this.calls.push({ method, params });
    if (method === 'synthesize') {
      if (this.synthImpl) return this.synthImpl(params);
      return { wav_b64: 'UklGRg==', sample_rate: 16000, duration_ms: 1000, envelope: [], envelope_fps: 60, words: [], engine: 'winrt_onecore', voice_id: 'v' };
    }
    return {};
  }
}

function setup(init, opts = {}) {
  const bus = makeBus();
  const settings = makeSettings(bus, init, opts);
  const client = new FakeClient();
  const sidecar = new FakeSidecar();
  const voice = createVoice({ bus, settings, ipc: null, paths: { baseDir: () => '.' } },
    { sidecar, client, log: () => {}, playerStartMs: 30, playerEndExtraMs: 30, flushDelayMs: 0, speechResultWaitMs: 40 });
  return { bus, settings, client, sidecar, voice };
}

const NF = (score, near, extra = {}) => ({ near, score, threshold: 0.5, speech_dbfs: -24.3, noise_dbfs: -55, snr_db: 30.7, ref_dbfs: -28, calibrated: false, basis: 'level+snr', ...extra });
let segN = 0;
const tr = (voice, extra = {}, flags = {}) => ({
  type: 'transcript', kind: 'final', epoch: voice.epoch, seg_id: `s-${++segN}`, text: '오늘 뭐 먹지', filtered: null, latency_ms: 300,
  flags: { during_tts: false, is_stop_keyword: false, stop_keyword: null, echo_suspected: false, addressed: false, ...flags },
  near_field: NF(0.8, true), ...extra,
});
const vad = (voice, event, seg, extra = {}) => ({ type: 'vad', event, epoch: voice.epoch, seg_id: seg, during_tts: false, ...extra });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. 근거리 판정 ----------
test('voice.final에 nearField·nearFieldScore·nearFieldInfo 포함(답할지는 정하지 않음)', () => {
  const { bus, client, voice } = setup();
  client.emit('message', tr(voice, { near_field: NF(0.82, true) }));
  client.emit('message', tr(voice, { near_field: NF(0.21, false, { speech_dbfs: -45, snr_db: 7 }) }));
  const f = bus.of('voice.final');
  assert.strictEqual(f.length, 2, '근거리가 아니어도 voice.final은 그대로 나감(판단은 대화 계층)');
  assert.strictEqual(f[0].nearField, true);
  assert.strictEqual(f[0].nearFieldScore, 0.82);
  assert.strictEqual(f[0].nearFieldInfo.speechDbfs, -24.3);
  assert.strictEqual(f[1].nearField, false);
  assert.strictEqual(f[1].nearFieldScore, 0.21);
});

test('near_field 정보 없음(구버전·판정 불가) → nearField false, 점수 0', () => {
  assert.deepStrictEqual(nearFieldOf({}), { nearField: false, nearFieldScore: 0, info: null });
  assert.deepStrictEqual(nearFieldOf({ near_field: { basis: 'none', near: false, score: 0 } }).nearField, false);
  assert.strictEqual(nearFieldOf({ near_field: { near: true, score: 7 } }).nearFieldScore, 1);   // 0~1로 자름
});

test('보정: 이름 호출·이어지는 대화만 기록, 숫자만 설정에 저장, 사이드카에 config 전달', () => {
  const { bus, client, voice, settings } = setup({ 'voice.nearFieldCalib': [], 'voice.nearFieldSensitivity': 0.5 });
  client.emit('message', tr(voice, { near_field: NF(0.9, true, { speech_dbfs: -22.04 }) }, { addressed: true }));
  client.emit('message', tr(voice, { near_field: NF(0.9, true, { speech_dbfs: -10 }) }));   // 이름 없음·대화 아님 → 보정 안 함
  assert.deepStrictEqual(settings.get('voice.nearFieldCalib'), [-22]);
  const cfg = client.calls.filter((c) => c.method === 'config').at(-1);
  assert.deepStrictEqual(cfg.params.near_field, { history: [-22], sensitivity: 0.5 });
  assert.strictEqual(bus.of('voice.final').length, 2);
  // 재생 중 보관 발화·에코는 보정에 안 씀
  bus.emitEvent('tts.playing', { turnId: 1 });
  client.emit('message', tr(voice, { near_field: NF(0.9, true, { speech_dbfs: -5 }) }, { addressed: true, during_tts: true }));
  assert.deepStrictEqual(settings.get('voice.nearFieldCalib'), [-22]);
});

test('보정 목록은 최대 30개, 민감도 변경 시 사이드카에 다시 전달', () => {
  const { client, voice, settings } = setup({ 'voice.nearFieldCalib': Array.from({ length: 30 }, () => -30), 'voice.nearFieldSensitivity': 0.5 });
  client.emit('message', tr(voice, { near_field: NF(0.9, true, { speech_dbfs: -20 }) }, { addressed: true }));
  const h = settings.get('voice.nearFieldCalib');
  assert.strictEqual(h.length, 30);
  assert.strictEqual(h.at(-1), -20);
  settings.set('voice.nearFieldSensitivity', 0.8);
  assert.strictEqual(client.calls.filter((c) => c.method === 'config').at(-1).params.near_field.sensitivity, 0.8);
});

test('설정 키 등록 전(set 예외)에도 동작: 보정은 메모리에만 유지', () => {
  const { client, voice } = setup({}, { strict: true });
  client.emit('message', tr(voice, { near_field: NF(0.9, true, { speech_dbfs: -25 }) }, { addressed: true }));
  assert.deepStrictEqual(voice.nearFieldCalibration(), { history: [-25], sensitivity: 0.5 });
});

test('사이드카 연결 시 config에 이름·근거리 보정 전달', () => {
  const { client } = setup({ 'voice.nearFieldCalib': [-24, -26], 'voice.nearFieldSensitivity': 0.3 });
  client.emit('open', { type: 'hello_ok', stt: 'ready', tts: 'ready' });
  const cfg = client.calls.find((c) => c.method === 'config');
  assert.deepStrictEqual(cfg.params.near_field, { history: [-24, -26], sensitivity: 0.3 });
  assert.deepStrictEqual(cfg.params.names, ['히요리']);
});

// ---------- 2. 듣기 상태 ----------
test('발화 시작 → voice.speechStart, 결과 → voice.speechEnd(final)가 voice.final보다 먼저', () => {
  const { bus, client, voice } = setup();
  client.emit('message', vad(voice, 'speech_start', 's-a'));
  assert.strictEqual(bus.of('voice.speechStart').length, 1);
  assert.strictEqual(bus.of('voice.speechStart')[0].segId, 's-a');
  client.emit('message', vad(voice, 'speech_end', 's-a'));
  assert.strictEqual(bus.of('voice.speechEnd').length, 0, '인식 결과를 기다림');
  client.emit('message', tr(voice, { seg_id: 's-a' }));
  const end = bus.of('voice.speechEnd');
  assert.strictEqual(end.length, 1);
  assert.strictEqual(end[0].result, 'final');
  const types = bus.log.map((e) => e.type);
  assert.ok(types.indexOf('voice.speechEnd') < types.indexOf('voice.final'));
});

test('너무 짧은 발화·걸러진 결과·결과 없음 → voice.speechEnd(result none)', async () => {
  const { bus, client, voice } = setup();
  client.emit('message', vad(voice, 'speech_start', 's-b'));
  client.emit('message', vad(voice, 'speech_end', 's-b', { dropped: 'too_short' }));
  client.emit('message', vad(voice, 'speech_start', 's-c'));
  client.emit('message', vad(voice, 'speech_end', 's-c'));
  client.emit('message', tr(voice, { seg_id: 's-c', filtered: 'hallucination' }));
  client.emit('message', vad(voice, 'speech_start', 's-d'));
  client.emit('message', vad(voice, 'speech_end', 's-d'));   // 결과가 오지 않음(STT 준비 안 됨 등)
  await tick(80);
  const end = bus.of('voice.speechEnd');
  assert.deepStrictEqual(end.map((e) => [e.segId, e.result, e.reason]),
    [['s-b', 'none', 'too_short'], ['s-c', 'none', 'filtered:hallucination'], ['s-d', 'none', 'no-result']]);
  assert.strictEqual(bus.of('voice.final').length, 0);
});

test('캐릭터 재생 중(에코 가능) 시작은 듣기 상태를 내지 않음', () => {
  const { bus, client, voice } = setup();
  client.emit('message', vad(voice, 'speech_start', 's-e', { during_tts: true }));
  bus.emitEvent('tts.playing', { turnId: 1 });
  client.emit('message', vad(voice, 'speech_start', 's-f'));
  client.emit('message', vad(voice, 'speech_end', 's-f'));
  assert.strictEqual(bus.of('voice.speechStart').length, 0);
  assert.strictEqual(bus.of('voice.speechEnd').length, 0);
  assert.strictEqual(bus.of('voice.vad').length, 3, 'voice.vad는 기존대로');
});

test('마이크 꺼짐·이전 epoch → speechStart/End 절대 안 냄(열린 발화도 조용히 버림)', async () => {
  const { bus, client, voice, settings } = setup();
  client.emit('message', vad(voice, 'speech_start', 's-g'));
  const oldEp = voice.epoch;
  settings.set('mic.enabled', false);
  client.emit('message', { type: 'vad', event: 'speech_end', epoch: oldEp, seg_id: 's-g' });
  client.emit('message', vad(voice, 'speech_start', 's-h'));          // 꺼진 상태(새 epoch)
  client.emit('message', tr(voice, { seg_id: 's-h' }));
  settings.set('mic.enabled', true);
  client.emit('message', { type: 'vad', event: 'speech_start', epoch: oldEp, seg_id: 's-i' });   // 옛 epoch
  await tick(80);
  assert.strictEqual(bus.of('voice.speechStart').length, 1, '마이크 끄기 전 첫 시작만');
  assert.strictEqual(bus.of('voice.speechEnd').length, 0);
  assert.strictEqual(bus.of('voice.final').length, 0);
});

// ---------- 3. 음성 보조 폴더 ----------
test('음성 보조 폴더: 실행 폴더가 아니라 앱 코드 기준', () => {
  const codeRoot = path.resolve(__dirname, '..', '..');
  const r = resolveVoiceDir({ env: {}, codeRoot, baseDir: 'C:\\다른실행폴더', resourcesPath: null, exists: (p) => p === path.join(codeRoot, 'voice', 'server.py') });
  assert.strictEqual(r.dir, path.join(codeRoot, 'voice'));
  assert.strictEqual(r.source, 'code');
  // 실제 저장소에서 기본값으로 찾은 경로에 server.py가 있다
  const real = resolveVoiceDir({ env: {}, baseDir: 'C:\\없는폴더' });
  assert.strictEqual(real.dir, path.join(codeRoot, 'voice'));
});

test('음성 보조 폴더: 환경 변수·설정 지정, 패키지(app.asar → unpacked), resources, 실행 폴더 순', () => {
  assert.deepStrictEqual(resolveVoiceDir({ env: { LIVE2DAI_VOICE_DIR: 'D:\\v' } }), { dir: path.resolve('D:\\v'), source: 'env' });
  assert.strictEqual(resolveVoiceDir({ override: 'E:\\x', env: { LIVE2DAI_VOICE_DIR: 'D:\\v' } }).source, 'setting');
  const asar = 'C:\\Apps\\live2d-ai\\resources\\app.asar';
  const un = path.join('C:\\Apps\\live2d-ai\\resources\\app.asar.unpacked', 'voice');
  let r = resolveVoiceDir({ env: {}, codeRoot: asar, resourcesPath: 'C:\\Apps\\live2d-ai\\resources', exists: (p) => p === path.join(un, 'server.py') });
  assert.deepStrictEqual(r, { dir: un, source: 'code' });
  r = resolveVoiceDir({ env: {}, codeRoot: asar, resourcesPath: 'C:\\R', exists: (p) => p === path.join('C:\\R', 'voice', 'server.py') });
  assert.strictEqual(r.source, 'resources');
  r = resolveVoiceDir({ env: {}, codeRoot: 'C:\\code', resourcesPath: null, baseDir: 'C:\\B', exists: (p) => p === path.join('C:\\B', 'voice', 'server.py') });
  assert.strictEqual(r.source, 'base');
  r = resolveVoiceDir({ env: {}, codeRoot: 'C:\\code', resourcesPath: null, baseDir: 'C:\\B', exists: () => false });
  assert.deepStrictEqual(r, { dir: path.join('C:\\code', 'voice'), source: 'code' }, '아무 데도 없으면 코드 기준 경로로 실패 안내');
});

// ---------- 4. 안내 중복 방지 ----------
test('합성 실패가 답변마다 반복돼도 app.notice는 한 번, 회복 시 한 번', async () => {
  const { bus, client } = setup();
  client.synthImpl = async () => { throw new Error('엔진 오류'); };
  for (let i = 0; i < 3; i++) { bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' }); await tick(5); }
  assert.strictEqual(bus.of('tts.error').length, 3, 'tts.error는 차례마다(대화 계층 진행용)');
  assert.deepStrictEqual(bus.of('tts.error').map((e) => e.notified), [true, false, false]);
  assert.strictEqual(bus.of('app.notice').length, 1);
  client.synthImpl = null;
  for (let i = 0; i < 2; i++) { bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' }); await tick(5); }
  assert.deepStrictEqual(bus.of('app.notice').map((n) => n.state), ['tts-failed', 'ok']);
});

test('음성 보조 미설치 → 안내 1회(경로 노출 없음), 이후 합성 실패는 추가 안내 없음, 다시 연결 시 1회', async () => {
  const { bus, client, sidecar } = setup();
  const err = Object.assign(new Error('음성 보조 프로그램이 설치되지 않았습니다'), { code: 'NOT_INSTALLED', detail: 'D:\\긴\\경로\\python.exe' });
  sidecar.emit('failed', err);
  sidecar.emit('failed', err);
  client.synthImpl = async () => { throw new Error('음성 보조 프로그램이 준비되지 않았습니다'); };
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' });
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' });
  await tick(10);
  let n = bus.of('app.notice');
  assert.strictEqual(n.length, 1);
  assert.strictEqual(n[0].state, 'not-installed');
  assert.ok(!n[0].message.includes('python.exe'));
  assert.strictEqual(bus.of('voice.status').at(-1).errorDetail, 'D:\\긴\\경로\\python.exe');
  client.emit('open', { type: 'hello_ok', stt: 'ready', tts: 'ready' });
  client.emit('open', { type: 'hello_ok', stt: 'ready', tts: 'ready' });
  n = bus.of('app.notice');
  assert.deepStrictEqual(n.map((x) => x.state), ['not-installed', 'ok']);
});

test('예비 엔진 대체 안내는 상태가 바뀔 때만', async () => {
  const { bus, client } = setup();
  client.synthImpl = async () => ({ wav_b64: 'x', sample_rate: 16000, duration_ms: 10, envelope: [], words: [], engine: 'sapi5', voice_id: 'v', fallback_from: 'winrt_onecore' });
  for (let i = 0; i < 3; i++) { bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' }); await tick(5); }
  assert.strictEqual(bus.of('tts.audio').length, 3);
  assert.deepStrictEqual(bus.of('app.notice').filter((n) => n.category === 'engine').map((n) => n.state), ['fallback:winrt_onecore']);
  await tick(60);   // 재생 창 없음(no-player) 안내도 여러 번 실패해도 한 번만
  assert.strictEqual(bus.of('app.notice').filter((n) => n.category === 'player').length, 1);
});
