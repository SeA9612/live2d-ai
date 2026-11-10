'use strict';
// 음성 연결(카테고리 8·9). 파이썬 음성 보조 프로세스를 띄우고, 버스 이벤트와 잇는다.
// 계약: docs/teams/08-09-음성.md
const path = require('path');
const { Sidecar } = require('./sidecar');
const { VoiceClient } = require('./client');
const { TranscriptGate } = require('./rules');

const PREVIEW_TEXT = '안녕! 오늘 하루는 어땠어? 나는 네 목소리가 궁금했어.';
const PLAYER_START_MS = 4000;    // tts.audio 후 재생 시작 신호를 기다리는 시간
const PLAYER_END_EXTRA_MS = 4000;

function createVoice(ctx, deps = {}) {
  const { bus, settings, ipc, paths } = ctx;
  const log = deps.log || ((...a) => console.log('[voice]', ...a));
  const voiceDir = deps.voiceDir || path.join(paths.baseDir(), 'voice');
  const sidecar = deps.sidecar || new Sidecar({
    voiceDir,
    python: process.env.LIVE2DAI_VOICE_PYTHON || undefined,
  });
  const client = deps.client || new VoiceClient();
  const shortcut = deps.globalShortcut || null;
  const gate = new TranscriptGate({ now: deps.now });

  const status = {
    mic: 'off', stt: 'loading', tts: 'loading', sidecar: 'starting',
    sttDevice: null, capture: null, error: null, epoch: 0,
  };
  let stopGen = 0;                       // tts.stop마다 증가 → 진행 중 합성 결과 폐기
  let synthChain = Promise.resolve();
  let audioSeq = 0;
  const watch = new Map();               // audioId → { turnId, timer }
  let shortcutKey = null;
  let noPlayerNotified = false;
  let failedNotified = false;

  // ---------- 상태 ----------
  function pushStatus(patch = {}) {
    Object.assign(status, patch);
    const micOn = !!settings.get('mic.enabled');
    status.mic = !micOn ? 'off' : (status.capture && status.capture.state === 'error' ? 'error' : 'on');
    status.epoch = gate.epoch;
    bus.emitEvent('voice.status', { ...status });
  }

  // ---------- 마이크 ----------
  function applyMic(on) {
    const epoch = gate.setMic(on);
    // 보조 프로세스에 먼저 알려 버퍼를 지우게 한다(실패해도 epoch 검사로 결과는 버려짐)
    if (client.ready) client.rpc('mic_state', { on: !!on, epoch }).catch((e) => log('mic_state 실패', e.message));
    bus.emitEvent('voice.mic', { on: !!on, epoch, deviceId: settings.get('mic.deviceId') });
    pushStatus();
    return epoch;
  }

  function setMic(on) { return settings.set('mic.enabled', !!on); }
  function toggleMic() { return setMic(!settings.get('mic.enabled')); }

  function registerShortcut() {
    if (!shortcut) return;
    if (shortcutKey) { try { shortcut.unregister(shortcutKey); } catch { /* 무시 */ } shortcutKey = null; }
    const key = settings.get('mic.shortcut');
    if (!key) return;
    let ok = false;
    try { ok = shortcut.register(key, () => toggleMic()); } catch { ok = false; }
    if (ok) shortcutKey = key;
    else bus.emitEvent('app.notice', { level: 'warn', area: 'voice', message: `마이크 단축키(${key})를 등록하지 못했습니다. 다른 프로그램이 쓰고 있을 수 있습니다.` });
  }

  // ---------- 보조 프로세스 ----------
  sidecar.on('starting', () => pushStatus({ sidecar: 'starting' }));
  sidecar.on('listening', (ep) => {
    pushStatus({ sidecar: 'running', error: null });
    client.connect(ep);
    bus.emitEvent('voice.endpoint', { changed: true });   // 렌더러는 rpc('voice.endpoint')로 다시 받아 연결
  });
  sidecar.on('restarting', ({ wait, attempt }) => {
    pushStatus({ sidecar: 'restarting', stt: 'loading', tts: 'loading' });
    log(`보조 프로세스 재시작 ${attempt}회째(${wait}ms 후)`);
  });
  sidecar.on('exit', ({ code }) => { client.close(); log('보조 프로세스 종료', code); });
  sidecar.on('failed', (err) => {
    pushStatus({ sidecar: 'error', stt: 'error', tts: 'error', error: err.message });
    if (!failedNotified) {
      failedNotified = true;
      bus.emitEvent('app.notice', { level: 'error', area: 'voice', message: `음성 기능을 쓸 수 없습니다: ${err.message}` });
    }
  });
  sidecar.on('log', (line) => { if (process.env.LIVE2DAI_VOICE_DEBUG) log('[py]', line); });

  client.on('open', (hello) => {
    applyStatusMsg(hello);
    client.rpc('config', { names: [settings.get('character.name')], partials: true }).catch(() => {});
    client.rpc('mic_state', { on: gate.micOn, epoch: gate.epoch }).catch(() => {});
  });
  client.on('close', () => pushStatus({ stt: 'loading', tts: 'loading' }));
  client.on('message', (m) => {
    if (m.type === 'status') applyStatusMsg(m);
    else if (m.type === 'transcript') onTranscript(m);
    else if (m.type === 'vad') {
      if (m.epoch === gate.epoch && gate.micOn) bus.emitEvent('voice.vad', { event: m.event, duringTts: !!m.during_tts });
    } else if (m.type === 'error') log('보조 프로세스 오류', m.code, m.message);
  });

  function applyStatusMsg(m) {
    const patch = {};
    if (m.stt) patch.stt = m.stt === 'degraded_cpu' ? 'ready' : m.stt;
    if (m.stt === 'degraded_cpu') patch.sttNote = 'GPU를 쓸 수 없어 CPU로 인식합니다(느림)';
    if (m.stt_device) patch.sttDevice = m.stt_device;
    if (m.stt_error) patch.error = m.stt_error;
    if (m.tts) patch.tts = m.tts;
    pushStatus(patch);
  }

  // ---------- 음성 인식 결과 ----------
  function onTranscript(m) {
    if (!settings.get('mic.enabled')) return;
    for (const a of gate.onTranscript(m)) {
      if (a.action === 'stop') {
        bus.emitEvent('voice.stopKeyword', { keyword: a.event.keyword, text: a.event.text, early: a.event.early });
        stopSpeaking('stop-keyword');
      } else if (a.action === 'final') {
        bus.emitEvent('voice.final', a.event);
      } else if (a.action === 'partial') {
        bus.emitEvent('voice.partial', a.event);
      } else if (a.action === 'hold') {
        log('재생 중 발화 보관:', a.event.text);
      } else if (process.env.LIVE2DAI_VOICE_DEBUG) {
        log('버림', a.reason, m.text);
      }
    }
  }

  function flushHeld(opts) {
    for (const ev of gate.flushHeld(opts)) bus.emitEvent('voice.final', ev);
  }

  // ---------- 음성 합성 ----------
  async function synthesize(text, opt = {}) {
    return client.rpc('synthesize', {
      text,
      engine: opt.engine || settings.get('voice.engine'),
      voice_id: opt.voiceId !== undefined ? opt.voiceId : settings.get('voice.voiceId'),
      rate: opt.rate || settings.get('voice.rate'),
      volume: 1.0,              // 음량은 재생 쪽(렌더러 GainNode)에서 바로 적용
    }, 30000);
  }

  function audioEvent(turnId, text, r, extra = {}) {
    const audioId = `a${++audioSeq}`;
    return {
      audioId, turnId, text,
      wav: r.wav_b64, sampleRate: r.sample_rate, durationMs: r.duration_ms,
      envelope: r.envelope, envelopeFps: r.envelope_fps, words: r.words,
      engine: r.engine, voiceId: r.voice_id, fallbackFrom: r.fallback_from || null,
      ...extra,
    };
  }

  bus.on('tts.request', (ev) => {
    const { turnId, text } = ev;
    const gen = stopGen;
    const skip = (reason) => bus.emitEvent('tts.stopped', { turnId, reason, skipped: true });
    if (!settings.get('voice.outputEnabled')) return skip('output-off');
    if (bus.isStale(turnId)) return skip('stale');
    synthChain = synthChain.then(async () => {
      if (gen !== stopGen) return skip('stopped');
      if (bus.isStale(turnId)) return skip('stale');
      let r;
      try {
        r = await synthesize(text);
      } catch (err) {
        bus.emitEvent('tts.error', { turnId, message: err.message });
        bus.emitEvent('app.notice', { level: 'warn', area: 'voice', message: '목소리를 만들지 못했어요. 채팅으로 계속할게요.' });
        return;
      }
      if (r.fallback_from) {
        bus.emitEvent('app.notice', { level: 'warn', area: 'voice', message: `선택한 음성 엔진(${r.fallback_from})이 실패해 ${r.engine}로 대신 읽었어요.` });
      }
      if (gen !== stopGen) return skip('stopped');
      if (bus.isStale(turnId)) return skip('stale');
      if (!settings.get('voice.outputEnabled')) return skip('output-off');
      const out = audioEvent(turnId, text, r);
      watchPlayback(out);
      bus.emitEvent('tts.audio', out);
    });
  });

  // 재생 쪽(캐릭터 창)이 응답하지 않을 때 대화가 멈추지 않도록 끝 신호를 대신 낸다
  function watchPlayback(out) {
    const timer = setTimeout(() => {
      watch.delete(out.audioId);
      log('재생 시작 신호 없음 → 건너뜀', out.audioId);
      if (!noPlayerNotified) {
        noPlayerNotified = true;
        bus.emitEvent('app.notice', { level: 'warn', area: 'voice', message: '캐릭터 창에서 음성을 재생하지 못했어요. 채팅으로 계속할게요.' });
      }
      gate.setPlaying(false);
      flushHeld();
      bus.emitEvent('tts.stopped', { turnId: out.turnId, audioId: out.audioId, reason: 'no-player' });
    }, deps.playerStartMs || PLAYER_START_MS);
    watch.set(out.audioId, { turnId: out.turnId, timer, durationMs: out.durationMs });
  }

  bus.on('tts.playing', (ev) => {
    if (ev.preview) return;
    gate.setPlaying(true);
    const w = ev.audioId && watch.get(ev.audioId);
    if (w) {
      clearTimeout(w.timer);
      w.timer = setTimeout(() => {
        watch.delete(ev.audioId);
        log('재생 끝 신호 없음 → 끝난 것으로 처리', ev.audioId);
        gate.setPlaying(false);
        flushHeld();
        bus.emitEvent('tts.stopped', { turnId: w.turnId, audioId: ev.audioId, reason: 'timeout' });
      }, (w.durationMs || 0) + (deps.playerEndExtraMs || PLAYER_END_EXTRA_MS));
    }
  });

  bus.on('tts.stopped', (ev) => {
    if (ev.preview || ev.skipped) return;
    const w = ev.audioId && watch.get(ev.audioId);
    if (w) { clearTimeout(w.timer); watch.delete(ev.audioId); }
    gate.setPlaying(false);
    // 다음 문장이 곧바로 이어질 수 있으니 잠깐 기다렸다가 보관 발화를 내보낸다
    setTimeout(() => { if (!gate.playing) flushHeld(); }, deps.flushDelayMs ?? 400);
  });

  bus.on('tts.error', (ev) => {
    const w = ev.audioId && watch.get(ev.audioId);
    if (w) { clearTimeout(w.timer); watch.delete(ev.audioId); }
    gate.setPlaying(false);
  });

  bus.on('tts.stop', () => {
    stopGen += 1;
    for (const [id, w] of watch) { if (w.timer) clearTimeout(w.timer); watch.delete(id); }
  });

  function stopSpeaking(reason = 'user') {
    bus.emitEvent('tts.stop', { reason });
  }

  async function preview(args = {}) {
    const r = await synthesize(args.text || PREVIEW_TEXT, {
      engine: args.engine, voiceId: args.voiceId, rate: args.rate,
    });
    const out = audioEvent(null, args.text || PREVIEW_TEXT, r, { preview: true });
    bus.emitEvent('tts.audio', out);
    return { ok: true, engine: r.engine, voiceId: r.voice_id, durationMs: r.duration_ms, fallbackFrom: r.fallback_from || null };
  }

  // ---------- 설정 ----------
  bus.on('settings.changed', (ev) => {
    if (ev.key === 'mic.enabled') applyMic(ev.value);
    else if (ev.key === 'mic.shortcut') registerShortcut();
    else if (ev.key === 'character.name' && client.ready) client.rpc('config', { names: [ev.value] }).catch(() => {});
    else if (ev.key === 'voice.outputEnabled' && ev.value === false) stopSpeaking('output-off');
  });

  bus.on('voice.capture', (ev) => {
    pushStatus({ capture: { state: ev.state, message: ev.message || null, settings: ev.settings || null, label: ev.label || null } });
  });

  bus.on('app.quitting', () => {
    if (shortcut && shortcutKey) { try { shortcut.unregister(shortcutKey); } catch { /* 무시 */ } }
    client.close();
    sidecar.stop();
  });

  // ---------- 렌더러 요청 ----------
  if (ipc) {
    ipc.allowToRenderer('voice.mic');
    ipc.allowToRenderer('voice.endpoint');
    ipc.allowToRenderer('voice.stopKeyword');
    ipc.allowToRenderer('voice.vad');
    ipc.allowToRenderer('mic.audioLevel');
    ipc.allowFromRenderer('voice.capture');
    ipc.handle('voice.endpoint', () => {
      const ep = sidecar.endpoint;
      return {
        url: ep && client.ready ? ep.url : null,
        token: ep && client.ready ? ep.token : null,
        mic: { on: gate.micOn, epoch: gate.epoch },
        deviceId: settings.get('mic.deviceId'),
        volume: settings.get('voice.volume'),
      };
    });
    ipc.handle('voice.status', () => ({ ...status, shortcut: settings.get('mic.shortcut'), shortcutRegistered: !!shortcutKey }));
    ipc.handle('voice.listEngines', () => client.rpc('list_engines'));
    ipc.handle('voice.listVoices', ({ engine } = {}) => client.rpc('list_voices', { engine: engine || settings.get('voice.engine') }));
    ipc.handle('voice.preview', (args) => preview(args));
    ipc.handle('voice.stopSpeaking', () => { stopSpeaking('user'); return true; });
    ipc.handle('voice.setMic', ({ on }) => setMic(on));
    ipc.handle('voice.toggleMic', () => toggleMic());
    ipc.handle('voice.restart', () => { failedNotified = false; sidecar.restart(); return true; });
  }

  // ---------- 시작 ----------
  gate.setMic(!!settings.get('mic.enabled'));
  pushStatus();
  registerShortcut();
  sidecar.start();

  return {
    stopSpeaking, setMic, toggleMic, preview, synthesize,
    status: () => ({ ...status }),
    get epoch() { return gate.epoch; },
    listEngines: () => client.rpc('list_engines'),
    listVoices: (engine) => client.rpc('list_voices', { engine: engine || settings.get('voice.engine') }),
    _gate: gate, _client: client, _sidecar: sidecar,
  };
}

function init(ctx) {
  const { globalShortcut } = require('electron');
  return createVoice(ctx, { globalShortcut });
}

module.exports = { init, createVoice, PREVIEW_TEXT };
