'use strict';
// 음성 연결(카테고리 8·9). 파이썬 음성 보조 프로세스를 띄우고, 버스 이벤트와 잇는다.
// 계약: docs/teams/08-09-음성.md
const path = require('path');
const { Sidecar, resolveVoiceDir } = require('./sidecar');
const { VoiceClient } = require('./client');
const { TranscriptGate } = require('./rules');
const { nameVariants } = require('./names');
const { createReactions } = require('./reactions');

const PREVIEW_TEXT = '안녕! 오늘 하루는 어땠어? 나는 네 목소리가 궁금했어.';
const PLAYER_START_MS = 4000;    // tts.audio 후 재생 시작 신호를 기다리는 시간
const PLAYER_END_EXTRA_MS = 4000;
const SPEECH_RESULT_WAIT_MS = 10000;   // 발화 끝 → 인식 결과를 기다리는 한도(넘으면 speechEnd result:'none')

// 근거리 판정 설정 키(core/settings.js에 등록 요청). 등록 전에는 기본값·메모리 보관으로 동작한다.
const KEY_SENS = 'voice.nearFieldSensitivity';   // 0~1, 기본 0.5. 높을수록 작은 목소리도 근거리로 본다
const KEY_CALIB = 'voice.nearFieldCalib';        // 숫자 배열(최근 인정된 사용자 발화 음량 dBFS, 최대 30개). 오디오 없음
const DEFAULT_SENS = 0.5;
const CALIB_MAX = 30;

function createVoice(ctx, deps = {}) {
  const { bus, settings, ipc, paths } = ctx;
  const log = deps.log || ((...a) => console.log('[voice]', ...a));
  const sget = (k, def) => { try { const v = settings.get(k); return v === undefined ? def : v; } catch { return def; } };
  const located = deps.voiceDir ? { dir: deps.voiceDir, source: 'deps' } : resolveVoiceDir({
    override: typeof sget('voice.sidecarDir', null) === 'string' ? sget('voice.sidecarDir', null) : null,
    baseDir: paths && paths.baseDir ? paths.baseDir() : null,
  });
  const voiceDir = located.dir;
  const sidecar = deps.sidecar || new Sidecar({
    voiceDir,
    python: process.env.LIVE2DAI_VOICE_PYTHON || undefined,
  });
  const client = deps.client || new VoiceClient();
  const shortcut = deps.globalShortcut || null;
  const gate = new TranscriptGate({ now: deps.now });

  const status = {
    mic: 'off', stt: 'loading', tts: 'loading', sidecar: 'starting',
    sttDevice: null, capture: null, error: null, epoch: 0, voiceDir, voiceDirSource: located.source,
  };
  let stopGen = 0;                       // tts.stop마다 증가 → 진행 중 합성 결과 폐기
  let synthChain = Promise.resolve();
  let saidOnStart = false;
  let audioSeq = 0;
  const watch = new Map();               // audioId → { turnId, timer }
  let shortcutKey = null;
  log('음성 보조 폴더', voiceDir, `(${located.source})`);

  // ---------- 안내(app.notice): 상태가 바뀔 때만 한 번 ----------
  // 분류별 마지막 상태를 기억하고, 같은 상태가 반복되면(답변마다 실패 등) 다시 알리지 않는다.
  //   service: 'ok' | 'not-installed' | 'crashed' | 'tts-failed'   (음성 보조·합성)
  //   stt:     'ok' | 'error'
  //   engine:  'ok' | 'fallback:<엔진>'
  //   player:  'ok' | 'none'
  const noticeState = new Map();
  function noticeOnChange(category, state, level, message) {
    const prev = noticeState.get(category) || 'ok';
    if (prev === state) return false;
    noticeState.set(category, state);
    if (message) bus.emitEvent('app.notice', { level, area: 'voice', category, state, message });
    return true;
  }
  const serviceDown = () => ['not-installed', 'crashed'].includes(noticeState.get('service'));

  // ---------- 근거리 판정 보정 ----------
  let calibMem = null;                   // 설정 키가 아직 없을 때 메모리 보관
  let calibWarned = false;
  function calibHistory() {
    const v = calibMem || sget(KEY_CALIB, []);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'number' && Number.isFinite(x)).slice(-CALIB_MAX) : [];
  }
  function sensitivity() {
    const s = sget(KEY_SENS, DEFAULT_SENS);
    return typeof s === 'number' && s >= 0 && s <= 1 ? s : DEFAULT_SENS;
  }
  function sendNearConfig() {
    if (!client.ready) return;
    client.rpc('config', { near_field: { history: calibHistory(), sensitivity: sensitivity() } }).catch(() => {});
  }
  // 사용자 본인 발화로 볼 수 있는 것(이름 호출·대화 이어짐, 재생 중 아님)만 보정에 쓴다.
  // 근거리 판정 자체로는 보정하지 않는다(TV 소리 쪽으로 기준이 끌려가는 것 방지).
  function maybeCalibrate(ev) {
    const db = ev.nearFieldInfo && ev.nearFieldInfo.speechDbfs;
    if (typeof db !== 'number' || ev.duringTts || ev.echoSuspected) return;
    if (ev.addressedBy !== 'name' && ev.addressedBy !== 'followup') return;
    const next = [...calibHistory(), Math.round(db * 10) / 10].slice(-CALIB_MAX);
    try {
      settings.set(KEY_CALIB, next);
      calibMem = null;
    } catch (e) {
      calibMem = next;
      if (!calibWarned) { calibWarned = true; log(`${KEY_CALIB} 설정 키 없음 → 보정값은 이번 실행 동안만 유지`, e.message); }
    }
    sendNearConfig();
  }

  // ---------- 듣기 상태(voice.speechStart / voice.speechEnd) ----------
  // 마이크 켜짐 + 현재 epoch + 캐릭터가 말하는 중이 아닐 때만 시작을 알린다(자기 목소리 에코로 듣기 표정 방지).
  // 시작을 알린 발화만 끝을 알린다. 마이크를 끄면 열린 발화는 조용히 버린다(꺼진 뒤에는 절대 내지 않음,
  // 듣기 상태 해제는 voice.mic {on:false}로 판단).
  const speech = new Map();              // `${epoch}:${segId}` → { segId, epoch, at, timer }
  const micLive = () => gate.micOn && !!settings.get('mic.enabled');
  function clearSpeech() {
    for (const s of speech.values()) clearTimeout(s.timer);
    speech.clear();
  }
  function endSpeech(key, result, reason, extra = {}) {
    const s = speech.get(key);
    if (!s) return;
    clearTimeout(s.timer);
    speech.delete(key);
    if (!micLive() || s.epoch !== gate.epoch) return;
    bus.emitEvent('voice.speechEnd', { segId: s.segId, epoch: s.epoch, result, reason, ms: Date.now() - s.at, ...extra });
  }
  function onVad(m) {
    if (m.epoch !== gate.epoch || !micLive()) return;
    bus.emitEvent('voice.vad', { event: m.event, duringTts: !!m.during_tts });
    const key = `${m.epoch}:${m.seg_id}`;
    if (m.event === 'speech_start') {
      if (m.during_tts || gate.playing || speech.has(key)) return;
      for (const k of [...speech.keys()]) endSpeech(k, 'none', 'superseded');
      const s = { segId: m.seg_id, epoch: m.epoch, at: Date.now(), timer: null };
      s.timer = setTimeout(() => endSpeech(key, 'none', 'no-end'), deps.speechMaxMs || 30000);
      speech.set(key, s);
      bus.emitEvent('voice.speechStart', { segId: m.seg_id, epoch: m.epoch });
    } else if (m.event === 'speech_end') {
      const s = speech.get(key);
      if (!s) return;
      if (m.dropped) { endSpeech(key, 'none', m.dropped); return; }
      clearTimeout(s.timer);
      s.timer = setTimeout(() => endSpeech(key, 'none', 'no-result'), deps.speechResultWaitMs || SPEECH_RESULT_WAIT_MS);
    }
  }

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
    clearSpeech();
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
    // 전체 경로는 안내 문구에 넣지 않고 상태(error/errorDetail)·로그에만 둔다
    pushStatus({ sidecar: 'error', stt: 'error', tts: 'error', error: err.message, errorDetail: err.detail || null });
    log('음성 보조 실패', err.code, err.message, err.detail || '');
    if (err.code === 'NOT_INSTALLED') {
      noticeOnChange('service', 'not-installed', 'error',
        '음성 보조 프로그램이 설치되지 않아 듣기·말하기를 쓸 수 없어요. 채팅으로 계속할게요. (설정 > 마이크·목소리에서 설치 방법 확인)');
    } else {
      noticeOnChange('service', 'crashed', 'error',
        '음성 보조 프로그램이 계속 멈춰서 듣기·말하기를 쉬어요. 채팅으로 계속할게요. (설정 > 마이크·목소리에서 다시 시도)');
    }
  });
  sidecar.on('log', (line) => { if (process.env.LIVE2DAI_VOICE_DEBUG) log('[py]', line); });

  client.on('open', (hello) => {
    applyStatusMsg(hello);
    if (serviceDown()) noticeOnChange('service', 'ok', 'info', '음성 기능이 다시 연결됐어요.');
    client.rpc('config', {
      names: [settings.get('character.name')], partials: true,
      near_field: { history: calibHistory(), sensitivity: sensitivity() },
      tts: { fish_api_key: settings.get('voice.fishApiKey') || '' },
    }).catch(() => {});
    client.rpc('mic_state', { on: gate.micOn, epoch: gate.epoch }).catch(() => {});
    // 확인용: 환경 변수에 문장을 주면 시작 후 한 번 그 문장을 읽는다(평소에는 쓰지 않음).
    if (reactions) setTimeout(() => reactions.prepare().catch(() => {}), 5000);
    const say = process.env.LIVE2DAI_SAY_ON_START;
    if (say && !saidOnStart) {
      saidOnStart = true;
      setTimeout(() => preview({ text: say })
        .then((r) => log('시작 문장 읽기:', r.engine, `${r.durationMs}ms`, r.fallbackFrom ? `(대체: ${r.fallbackFrom})` : ''))
        .catch((e) => log('시작 문장 읽기 실패', e.message)), 3000);
    }
  });
  client.on('close', () => { clearSpeech(); pushStatus({ stt: 'loading', tts: 'loading' }); });
  client.on('message', (m) => {
    if (m.type === 'status') applyStatusMsg(m);
    else if (m.type === 'transcript') onTranscript(m);
    else if (m.type === 'vad') onVad(m);
    else if (m.type === 'error') log('보조 프로세스 오류', m.code, m.message);
  });

  function applyStatusMsg(m) {
    const patch = {};
    if (m.stt) patch.stt = m.stt === 'degraded_cpu' ? 'ready' : m.stt;
    if (m.stt === 'degraded_cpu') patch.sttNote = 'GPU를 쓸 수 없어 CPU로 인식합니다(느림)';
    if (m.stt_device) patch.sttDevice = m.stt_device;
    if (m.stt_error) patch.error = m.stt_error;
    if (m.tts) patch.tts = m.tts;
    pushStatus(patch);
    if (m.stt === 'error') noticeOnChange('stt', 'error', 'warn', '음성 인식을 준비하지 못해 지금은 말을 알아들을 수 없어요. 채팅은 계속 쓸 수 있어요.');
    else if (m.stt === 'ready' || m.stt === 'degraded_cpu') noticeOnChange('stt', 'ok', null, null);
  }

  // ---------- 음성 인식 결과 ----------
  function onTranscript(m) {
    if (!settings.get('mic.enabled')) return;
    const key = `${m.epoch}:${m.seg_id}`;
    const closes = m.kind === 'final' && speech.has(key);
    const actions = gate.onTranscript(m);
    if (closes) {
      // 듣기 상태를 먼저 닫고 나서 voice.final을 낸다(대화 계층이 바로 생각 중으로 넘어가게)
      const a = actions.find((x) => x.action !== 'drop') || actions[0];
      const result = { final: 'final', hold: 'held', stop: 'stop' }[a && a.action] || 'none';
      endSpeech(key, result, result === 'none' ? (a && a.reason) || 'dropped' : null);
    }
    for (const a of actions) {
      if (a.action === 'stop') {
        bus.emitEvent('voice.stopKeyword', { keyword: a.event.keyword, text: a.event.text, early: a.event.early });
        stopSpeaking('stop-keyword');
      } else if (a.action === 'final') {
        bus.emitEvent('voice.final', a.event);
        maybeCalibrate(a.event);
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
        // 음성 보조가 이미 꺼진 상태로 안내됐으면 같은 원인이므로 다시 알리지 않는다.
        // notified: 이번 실패로 app.notice를 냈는지(대화 계층은 false면 채팅 안내를 생략 가능)
        const notified = serviceDown() ? false
          : noticeOnChange('service', 'tts-failed', 'warn', '목소리를 만들지 못해 당분간 글로만 답할게요.');
        bus.emitEvent('tts.error', { turnId, message: err.message, notified, repeat: !notified });
        return;
      }
      if (noticeState.get('service') === 'tts-failed') noticeOnChange('service', 'ok', 'info', '목소리가 다시 나와요.');
      if (r.fallback_from) {
        noticeOnChange('engine', `fallback:${r.fallback_from}`, 'warn', `선택한 음성 엔진(${r.fallback_from})이 실패해 ${r.engine}로 대신 읽고 있어요.`);
      } else {
        noticeOnChange('engine', 'ok', null, null);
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
      noticeOnChange('player', 'none', 'warn', '캐릭터 창에서 음성을 재생하지 못했어요. 채팅으로 계속할게요.');
      gate.setPlaying(false);
      flushHeld();
      bus.emitEvent('tts.stopped', { turnId: out.turnId, audioId: out.audioId, reason: 'no-player' });
    }, deps.playerStartMs || PLAYER_START_MS);
    watch.set(out.audioId, { turnId: out.turnId, timer, durationMs: out.durationMs });
  }

  bus.on('tts.playing', (ev) => {
    if (ev.preview) return;
    gate.setPlaying(true);
    noticeOnChange('player', 'ok', null, null);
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

  // 수동 재시작("다시 시도"). 안내 상태는 그대로 둔다: 또 실패하면 같은 상태라 다시 알리지 않고(설정 화면 상태로 확인),
  // 성공하면 연결 시 "다시 연결됐어요"를 한 번 알린다.
  function restart() { sidecar.restart(); return true; }

  async function preview(args = {}) {
    const r = await synthesize(args.text || PREVIEW_TEXT, {
      engine: args.engine, voiceId: args.voiceId, rate: args.rate,
    });
    const out = audioEvent(null, args.text || PREVIEW_TEXT, r, { preview: true });
    bus.emitEvent('tts.audio', out);
    return { ok: true, engine: r.engine, voiceId: r.voice_id, durationMs: r.duration_ms, fallbackFrom: r.fallback_from || null };
  }

  // ---------- 클릭 반응 소리 ----------
  const reactions = (paths && paths.settingsDir) ? createReactions({
    bus, settings, log,
    dir: path.join(paths.settingsDir(), '반응소리'),
    synthesize: (text) => synthesize(text),
    makeEvent: (text, r) => audioEvent(null, text, r, { preview: true, reaction: true }),
    isBusy: () => gate.playing || watch.size > 0,
  }) : null;

  // ---------- 설정 ----------
  bus.on('settings.changed', (ev) => {
    if (ev.key === 'mic.enabled') applyMic(ev.value);
    else if (ev.key === 'mic.shortcut') registerShortcut();
    else if (ev.key === 'character.name' && client.ready) client.rpc('config', { names: [ev.value] }).catch(() => {});
    else if (ev.key === 'voice.fishApiKey' && client.ready) client.rpc('config', { tts: { fish_api_key: ev.value || '' } }).catch(() => {});
    else if (ev.key === 'voice.outputEnabled' && ev.value === false) stopSpeaking('output-off');
    else if (ev.key === KEY_SENS || (ev.key === KEY_CALIB && !calibMem)) sendNearConfig();
  });

  bus.on('voice.capture', (ev) => {
    pushStatus({ capture: { state: ev.state, message: ev.message || null, settings: ev.settings || null, label: ev.label || null } });
  });

  bus.on('app.quitting', () => {
    clearSpeech();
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
    ipc.allowToRenderer('voice.speechStart');
    ipc.allowToRenderer('voice.speechEnd');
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
    ipc.handle('voice.restart', () => restart());
  }

  // ---------- 시작 ----------
  gate.setMic(!!settings.get('mic.enabled'));
  pushStatus();
  registerShortcut();
  sidecar.start();

  return {
    stopSpeaking, setMic, toggleMic, preview, synthesize,
    nameVariants: () => nameVariants(settings.get('character.name')), restart,
    voiceDir,
    nearFieldCalibration: () => ({ history: calibHistory(), sensitivity: sensitivity() }),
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
