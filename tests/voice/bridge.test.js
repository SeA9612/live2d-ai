'use strict';
// 음성 연결(app/main/voice) 규칙 테스트. 가짜 보조 프로세스 결과로 판정 로직을 확인한다.
// 실행: node --test tests/voice/
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createVoice } = require('../../app/main/voice');

function makeBus() {
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  bus.turnSeq = 0; bus.currentTurn = 0;
  bus.log = [];
  bus.emitEvent = (type, payload = {}) => {
    const ev = { type, ts: Date.now(), ...payload };
    bus.log.push(ev);
    bus.emit(type, ev); bus.emit('*', ev);
    return ev;
  };
  bus.newTurn = () => (bus.currentTurn = ++bus.turnSeq);
  bus.isStale = (t) => t !== undefined && t !== bus.currentTurn;
  bus.of = (type) => bus.log.filter((e) => e.type === type);
  return bus;
}

function makeSettings(bus, init = {}) {
  const v = {
    'mic.enabled': true, 'mic.deviceId': 'default', 'mic.shortcut': 'Ctrl+Alt+M',
    'voice.outputEnabled': true, 'voice.engine': 'winrt_onecore', 'voice.voiceId': '',
    'voice.volume': 0.8, 'voice.rate': 1.0, 'character.name': '히요리', ...init,
  };
  return {
    get: (k) => v[k],
    set: (k, val) => {
      if (v[k] === val) return false;
      v[k] = val; bus.emitEvent('settings.changed', { key: k, value: val }); return true;
    },
  };
}

class FakeSidecar extends EventEmitter {
  constructor() { super(); this.endpoint = { url: 'ws://127.0.0.1:1', token: 't' }; }
  start() {} stop() { this.stopped = true; } restart() {}
}

class FakeClient extends EventEmitter {
  constructor() { super(); this.ready = true; this.calls = []; this.synthImpl = null; }
  connect() {} close() {}
  async rpc(method, params) {
    this.calls.push({ method, params });
    if (method === 'synthesize') {
      if (this.synthImpl) return this.synthImpl(params);
      return { wav_b64: 'UklGRg==', sample_rate: 16000, duration_ms: 1000, envelope: [0, 0.5, 1], envelope_fps: 60, words: [], engine: 'winrt_onecore', voice_id: 'v' };
    }
    return {};
  }
}

class FakeShortcut {
  constructor() { this.reg = new Map(); }
  register(k, fn) { this.reg.set(k, fn); return true; }
  unregister(k) { this.reg.delete(k); }
}

function setup(init) {
  const bus = makeBus();
  const settings = makeSettings(bus, init);
  const client = new FakeClient();
  const sc = new FakeShortcut();
  const voice = createVoice({ bus, settings, ipc: null, paths: { baseDir: () => '.' } },
    { sidecar: new FakeSidecar(), client, globalShortcut: sc, log: () => {}, playerStartMs: 50, playerEndExtraMs: 50, flushDelayMs: 0 });
  return { bus, settings, client, sc, voice };
}

const tr = (voice, extra = {}, flags = {}) => ({
  type: 'transcript', kind: 'final', epoch: voice.epoch, seg_id: `s-${Math.random()}`, text: '안녕', filtered: null, latency_ms: 300,
  flags: { during_tts: false, is_stop_keyword: false, stop_keyword: null, echo_suspected: false, addressed: false, ...flags }, ...extra,
});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('일반 발화 → voice.final(source voice), 이름 호출 표시', () => {
  const { bus, client, voice } = setup();
  client.emit('message', tr(voice, { text: '히요리야 안녕' }, { addressed: true }));
  const f = bus.of('voice.final');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].source, 'voice');
  assert.strictEqual(f[0].addressed, true);
  assert.strictEqual(f[0].addressedBy, 'name');
});

test('마이크 끄면 epoch 증가, 보조 프로세스에 알림, 이전 epoch 결과·꺼진 상태 결과 버림', () => {
  const { bus, client, voice, settings } = setup();
  const old = voice.epoch;
  const pending = tr(voice, { text: '꺼지기 전 말' });
  settings.set('mic.enabled', false);
  assert.strictEqual(voice.epoch, old + 1);
  assert.deepStrictEqual(client.calls.at(-1), { method: 'mic_state', params: { on: false, epoch: old + 1 } });
  assert.strictEqual(bus.of('voice.mic').at(-1).on, false);
  assert.strictEqual(bus.of('voice.status').at(-1).mic, 'off');
  client.emit('message', pending);                         // 늦게 도착한 결과
  client.emit('message', tr(voice, { text: '꺼진 상태' }));   // 새 epoch지만 마이크 꺼짐
  settings.set('mic.enabled', true);
  client.emit('message', pending);                         // 다시 켠 뒤에도 옛 epoch 결과는 버림
  assert.strictEqual(bus.of('voice.final').length, 0);
  client.emit('message', tr(voice, { text: '새 말' }));
  assert.strictEqual(bus.of('voice.final').length, 1);
});

test('단축키로 마이크 토글', () => {
  const { sc, settings } = setup();
  sc.reg.get('Ctrl+Alt+M')();
  assert.strictEqual(settings.get('mic.enabled'), false);
  sc.reg.get('Ctrl+Alt+M')();
  assert.strictEqual(settings.get('mic.enabled'), true);
  settings.set('mic.shortcut', 'Ctrl+Alt+K');
  assert.ok(sc.reg.has('Ctrl+Alt+K') && !sc.reg.has('Ctrl+Alt+M'));
});

test('재생 중 정지 키워드 → voice.stopKeyword + tts.stop, 같은 발화 최종 결과는 중복 처리 안 함', () => {
  const { bus, client, voice } = setup();
  bus.emitEvent('tts.playing', { turnId: 1, audioId: 'x' });
  const seg = 's-k';
  client.emit('message', tr(voice, { kind: 'keyword', seg_id: seg, text: '그만 말해' }, { during_tts: true, is_stop_keyword: true, stop_keyword: '그만 말해' }));
  client.emit('message', tr(voice, { kind: 'final', seg_id: seg, text: '그만 말해' }, { during_tts: true, is_stop_keyword: true, stop_keyword: '그만 말해' }));
  assert.strictEqual(bus.of('voice.stopKeyword').length, 1);
  assert.strictEqual(bus.of('voice.stopKeyword')[0].keyword, '그만 말해');
  assert.strictEqual(bus.of('tts.stop').length, 1);
  assert.strictEqual(bus.of('voice.final').length, 0);
});

test('에코 의심 키워드·발화는 버림', () => {
  const { bus, client, voice } = setup();
  bus.emitEvent('tts.playing', { turnId: 1 });
  client.emit('message', tr(voice, { text: '그만 말해 볼게' }, { during_tts: true, is_stop_keyword: true, stop_keyword: '그만 말해', echo_suspected: true }));
  client.emit('message', tr(voice, { text: '산책하기 좋은 날씨네요' }, { during_tts: true, echo_suspected: true }));
  assert.strictEqual(bus.of('voice.stopKeyword').length, 0);
  assert.strictEqual(bus.of('tts.stop').length, 0);
  assert.strictEqual(bus.of('voice.final').length, 0);
});

test('재생 중 다른 말은 끊지 않고 보관했다가 재생이 끝나면 voice.final(duringTts)', async () => {
  const { bus, client, voice } = setup();
  bus.emitEvent('tts.playing', { turnId: 1 });
  client.emit('message', tr(voice, { text: '나도 그거 좋아해' }, { during_tts: true }));
  assert.strictEqual(bus.of('voice.final').length, 0);
  assert.strictEqual(bus.of('tts.stop').length, 0);
  bus.emitEvent('tts.stopped', { turnId: 1, reason: 'completed' });
  await tick(5);
  const f = bus.of('voice.final');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].duringTts, true);
  assert.ok(f[0].heldMs >= 0);
});

test('보관 중 마이크를 끄면 보관 발화도 버림', async () => {
  const { bus, client, voice, settings } = setup();
  bus.emitEvent('tts.playing', { turnId: 1 });
  client.emit('message', tr(voice, { text: '보관될 말' }, { during_tts: true }));
  settings.set('mic.enabled', false);
  bus.emitEvent('tts.stopped', { turnId: 1, reason: 'completed' });
  await tick(5);
  assert.strictEqual(bus.of('voice.final').length, 0);
});

test('재생 직후 8초 안의 말은 이름 없이도 addressed(followup)', () => {
  const { bus, client, voice } = setup();
  bus.emitEvent('tts.playing', { turnId: 1 });
  bus.emitEvent('tts.stopped', { turnId: 1 });
  client.emit('message', tr(voice, { text: '응 맞아' }));
  assert.strictEqual(bus.of('voice.final')[0].addressedBy, 'followup');
});

test('tts.request → 합성 → tts.audio(볼륨 1로 합성, 속도는 설정값)', async () => {
  const { bus, client } = setup({ 'voice.rate': 1.3 });
  const turnId = bus.newTurn();
  bus.emitEvent('tts.request', { turnId, text: '안녕' });
  await tick(5);
  const a = bus.of('tts.audio');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].turnId, turnId);
  assert.ok(a[0].wav && a[0].envelope.length === 3 && a[0].sampleRate === 16000 && a[0].audioId);
  const call = client.calls.find((c) => c.method === 'synthesize');
  assert.strictEqual(call.params.rate, 1.3);
  assert.strictEqual(call.params.volume, 1.0);
});

test('음성 출력 꺼짐·오래된 차례 → 합성 안 하고 tts.stopped(skipped)', async () => {
  const { bus, client, settings } = setup();
  settings.set('voice.outputEnabled', false);
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' });
  settings.set('voice.outputEnabled', true);
  const old = bus.newTurn(); bus.newTurn();
  bus.emitEvent('tts.request', { turnId: old, text: '늦은 말' });
  await tick(5);
  assert.strictEqual(client.calls.filter((c) => c.method === 'synthesize').length, 0);
  assert.deepStrictEqual(bus.of('tts.stopped').map((e) => e.reason), ['output-off', 'stale']);
  assert.strictEqual(bus.of('tts.audio').length, 0);
});

test('합성 중 tts.stop → 결과 버림', async () => {
  const { bus, client } = setup();
  let release;
  client.synthImpl = () => new Promise((r) => { release = () => r({ wav_b64: 'x', sample_rate: 16000, duration_ms: 10, envelope: [], words: [] }); });
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '긴 문장' });
  await tick(1);
  bus.emitEvent('tts.stop', { reason: 'stop-keyword' });
  release();
  await tick(5);
  assert.strictEqual(bus.of('tts.audio').length, 0);
  assert.strictEqual(bus.of('tts.stopped').at(-1).reason, 'stopped');
});

test('합성 실패 → tts.error + app.notice (대화는 계속)', async () => {
  const { bus, client } = setup();
  client.synthImpl = async () => { throw new Error('엔진 오류'); };
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' });
  await tick(5);
  assert.strictEqual(bus.of('tts.error').length, 1);
  assert.strictEqual(bus.of('app.notice').length, 1);
});

test('재생 창이 응답하지 않으면 tts.stopped(no-player)로 대화가 멈추지 않음', async () => {
  const { bus } = setup();
  bus.emitEvent('tts.request', { turnId: bus.newTurn(), text: '안녕' });
  await tick(100);
  assert.strictEqual(bus.of('tts.stopped').at(-1).reason, 'no-player');
});

test('재생 시작 신호가 오면 no-player 처리하지 않음', async () => {
  const { bus } = setup();
  const turnId = bus.newTurn();
  bus.emitEvent('tts.request', { turnId, text: '안녕' });
  await tick(5);
  const a = bus.of('tts.audio')[0];
  bus.emitEvent('tts.playing', { turnId, audioId: a.audioId });
  bus.emitEvent('tts.stopped', { turnId, audioId: a.audioId, reason: 'completed' });
  await tick(1200);
  assert.deepStrictEqual(bus.of('tts.stopped').map((e) => e.reason), ['completed']);
});

test('stopSpeaking() → tts.stop', () => {
  const { bus, voice } = setup();
  voice.stopSpeaking();
  assert.strictEqual(bus.of('tts.stop').length, 1);
});

test('미리듣기 → tts.audio(preview)', async () => {
  const { bus, voice, client } = setup();
  const r = await voice.preview({});
  assert.ok(r.ok);
  assert.strictEqual(bus.of('tts.audio')[0].preview, true);
  assert.match(client.calls.find((c) => c.method === 'synthesize').params.text, /목소리가 궁금했어/);
});
