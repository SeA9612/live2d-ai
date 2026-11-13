'use strict';
// 소리 담당 창(카테고리 8·9): 마이크 수집 → 음성 보조 프로세스, TTS 재생, 입 모양 신호.
// - 화면에 보이지 않는 창(app/main/audiohost)에서 돈다. 캐릭터는 3D(MateEngine)가 따로 그린다.
// - TTS는 반드시 마이크와 같은 이 창에서 재생한다(Chromium 에코 제거가 이 재생음을 마이크에서 빼 준다).
// - 입 모양은 메인으로 보내는 tts.lip {v}(3D 캐릭터용)와 window 'lipsync' 이벤트(시험 화면용)로 알린다.
// 내보내는 이벤트(window): 'lipsync' {value 0~1, ~60fps}, 'tts-state' {playing}, 'mic-level' {level}
// 필요 CSP: connect-src ws://127.0.0.1:*  (worklet은 'self')
(function () {
  const api = window.live2dai;
  if (!api) { console.warn('[voice] live2dai API 없음'); return; }
  const WORKLET_URL = new URL('mic-worklet.js', document.currentScript ? document.currentScript.src : location.href).href;
  const HDR = 16;           // "AUD0" + epoch(u32) + seq(u64)
  const LEVEL_EVERY_MS = 100;

  const st = {
    ws: null, wsReady: false, endpoint: null, reconnectTimer: null,
    micOn: false, epoch: 0, deviceId: 'default', seq: 0,
    stream: null, src: null, node: null, sink: null, capturing: false, starting: null,
    ctx: null, volume: 0.8, gain: null,
    queue: [], cur: null, lipTimer: null, progTimer: null,
    lastLevelAt: 0, levelMax: 0,
  };

  function log(...a) { console.log('[voice]', ...a); }

  function audioCtx() {
    if (!st.ctx || st.ctx.state === 'closed') {
      st.ctx = new AudioContext({ latencyHint: 'interactive' });
      st.gain = st.ctx.createGain();
      st.gain.gain.value = st.volume;
      st.gain.connect(st.ctx.destination);
    }
    if (st.ctx.state === 'suspended') st.ctx.resume().catch(() => {});
    return st.ctx;
  }

  // ---------- 보조 프로세스 연결 ----------
  async function connect() {
    clearTimeout(st.reconnectTimer);
    let ep;
    try { ep = await api.rpc('voice.endpoint'); } catch (e) { ep = null; }
    if (ep) {
      if (typeof ep.volume === 'number') setVolume(ep.volume);
      st.deviceId = ep.deviceId || 'default';
      applyMic(ep.mic.on, ep.mic.epoch);
    }
    if (!ep || !ep.url) { st.reconnectTimer = setTimeout(connect, 1500); return; }
    if (st.ws && st.endpoint === ep.url && st.ws.readyState <= 1) return;
    if (st.ws) { try { st.ws.close(); } catch { /* 무시 */ } }
    st.endpoint = ep.url;
    const ws = new WebSocket(ep.url);
    ws.binaryType = 'arraybuffer';
    st.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token: ep.token, role: 'audio', proto: 1 }));
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'hello_ok') {
        st.wsReady = true;
        log('보조 프로세스 연결됨');
        if (st.cur) sendPlayback('start', st.cur);   // 재연결 시 재생 상태 다시 알림
      }
    };
    ws.onclose = () => {
      if (st.ws !== ws) return;
      st.wsReady = false; st.ws = null; st.endpoint = null;
      st.reconnectTimer = setTimeout(connect, 1500);
    };
    ws.onerror = () => {};
  }

  function sendJson(obj) {
    if (st.ws && st.wsReady) { try { st.ws.send(JSON.stringify(obj)); } catch { /* 무시 */ } }
  }

  // ---------- 마이크 ----------
  function applyMic(on, epoch) {
    const epochChanged = epoch !== st.epoch;
    st.epoch = epoch;
    st.micOn = !!on;
    if (!on) stopCapture('off');
    else if (!st.capturing && !st.starting) startCapture();
    else if (epochChanged) st.seq = 0;
  }

  async function startCapture() {
    const run = (async () => {
      try {
        const audio = {
          echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
        };
        if (st.deviceId && st.deviceId !== 'default') audio.deviceId = { exact: st.deviceId };
        const stream = await navigator.mediaDevices.getUserMedia({ audio });
        if (!st.micOn) { stream.getTracks().forEach((t) => t.stop()); return; }   // 기다리는 사이 꺼짐
        const ctx = audioCtx();
        await ctx.audioWorklet.addModule(WORKLET_URL);
        if (!st.micOn) { stream.getTracks().forEach((t) => t.stop()); return; }
        const src = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'mic-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        const sink = ctx.createGain();
        sink.gain.value = 0;                 // 처리만 하고 소리는 내보내지 않음
        node.port.onmessage = (e) => onFrame(e.data);
        src.connect(node); node.connect(sink); sink.connect(ctx.destination);
        Object.assign(st, { stream, src, node, sink, capturing: true });
        const track = stream.getAudioTracks()[0];
        const s = track.getSettings();
        const settings = { echoCancellation: s.echoCancellation, noiseSuppression: s.noiseSuppression, autoGainControl: s.autoGainControl, sampleRate: s.sampleRate, deviceId: s.deviceId };
        log('마이크 켜짐', track.label, settings);
        api.emit('voice.capture', { state: 'on', label: track.label, settings });
        track.onended = () => { if (st.capturing) { stopCapture('ended'); api.emit('voice.capture', { state: 'error', message: '마이크 연결이 끊겼습니다' }); } };
      } catch (err) {
        log('마이크 열기 실패', err);
        const msg = err && err.name === 'NotAllowedError' ? '마이크 권한이 없습니다'
          : err && err.name === 'NotFoundError' ? '마이크를 찾을 수 없습니다'
            : err && err.name === 'OverconstrainedError' ? '선택한 마이크를 찾을 수 없습니다' : String(err && err.message || err);
        api.emit('voice.capture', { state: 'error', message: msg });
      } finally {
        st.starting = null;
      }
    })();
    st.starting = run;
    return run;
  }

  function stopCapture(reason) {
    const had = st.capturing;
    st.capturing = false;
    if (st.node) { try { st.node.port.postMessage('stop'); st.node.port.onmessage = null; st.node.disconnect(); } catch { /* 무시 */ } }
    if (st.src) { try { st.src.disconnect(); } catch { /* 무시 */ } }
    if (st.sink) { try { st.sink.disconnect(); } catch { /* 무시 */ } }
    // track.stop()으로 장치를 놓아야 OS 마이크 표시가 꺼진다
    if (st.stream) { st.lastTracks = st.stream.getTracks(); st.lastTracks.forEach((t) => t.stop()); }
    Object.assign(st, { stream: null, src: null, node: null, sink: null, seq: 0 });
    if (had) {
      log('마이크 꺼짐', reason);
      api.emit('voice.capture', { state: 'off' });
      api.emit('mic.audioLevel', { level: 0 });
      window.dispatchEvent(new CustomEvent('mic-level', { detail: { level: 0 } }));
    }
  }

  function onFrame({ pcm, rms }) {
    if (!st.capturing || !st.micOn) return;
    if (st.ws && st.wsReady) {
      const buf = new ArrayBuffer(HDR + pcm.byteLength);
      const dv = new DataView(buf);
      dv.setUint8(0, 0x41); dv.setUint8(1, 0x55); dv.setUint8(2, 0x44); dv.setUint8(3, 0x30); // AUD0
      dv.setUint32(4, st.epoch >>> 0, true);
      st.seq += 1;
      dv.setUint32(8, st.seq >>> 0, true);
      dv.setUint32(12, Math.floor(st.seq / 4294967296), true);
      new Uint8Array(buf, HDR).set(new Uint8Array(pcm));
      try { st.ws.send(buf); } catch { /* 무시 */ }
    }
    // 레벨: dBFS -60~0 → 0~1, 100ms마다 최대값
    const lvl = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 60));
    st.levelMax = Math.max(st.levelMax, lvl);
    const now = performance.now();
    if (now - st.lastLevelAt >= LEVEL_EVERY_MS) {
      const level = Math.round(st.levelMax * 100) / 100;
      api.emit('mic.audioLevel', { level });
      window.dispatchEvent(new CustomEvent('mic-level', { detail: { level } }));
      st.levelMax = 0;
      st.lastLevelAt = now;
    }
  }

  // ---------- TTS 재생 ----------
  function setVolume(v) {
    st.volume = Math.max(0, Math.min(1, Number(v)));
    if (st.gain && st.ctx) st.gain.gain.setTargetAtTime(st.volume, st.ctx.currentTime, 0.02);
  }

  function b64ToBuf(b64) {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u.buffer;
  }

  async function enqueue(ev) {
    const ctx = audioCtx();
    let buffer;
    try {
      buffer = await ctx.decodeAudioData(b64ToBuf(ev.wav));
    } catch (err) {
      log('음성 해석 실패', err);
      if (!ev.preview) api.emit('tts.error', { turnId: ev.turnId, audioId: ev.audioId, message: `재생 실패: ${err.message}` });
      return;
    }
    // 미리듣기는 이전 미리듣기를 대신한다
    if (ev.preview) {
      st.queue = st.queue.filter((q) => !q.ev.preview);
      if (st.cur && st.cur.ev.preview) stopCurrent('replaced');
    }
    st.queue.push({ ev, buffer });
    if (!st.cur) playNext();
  }

  function playNext() {
    const item = st.queue.shift();
    if (!item) return;
    const ctx = audioCtx();
    const src = ctx.createBufferSource();
    src.buffer = item.buffer;
    const fade = ctx.createGain();       // 정지 시 80ms 페이드용
    src.connect(fade); fade.connect(st.gain);
    const startAt = ctx.currentTime + 0.03;
    const cur = { ...item, src, fade, startAt, done: false };
    st.cur = cur;
    src.onended = () => finish(cur, 'completed');
    src.start(startAt);
    const { ev } = item;
    if (!ev.preview) api.emit('tts.playing', { turnId: ev.turnId, audioId: ev.audioId, text: ev.text });
    sendPlayback('start', cur);
    window.dispatchEvent(new CustomEvent('tts-state', { detail: { playing: true, turnId: ev.turnId, preview: !!ev.preview } }));
    const frameMs = 1000 / (ev.envelopeFps || 60);
    const env = ev.envelope || [];
    clearInterval(st.lipTimer);
    let lipTick = 0;
    st.lipTimer = setInterval(() => {
      const pos = (ctx.currentTime - startAt) * 1000;
      const i = Math.floor(pos / frameMs);
      const value = pos < 0 || i >= env.length ? 0 : env[i];
      window.dispatchEvent(new CustomEvent('lipsync', { detail: { value } }));
      // 3D 캐릭터(MateEngine)용: 메인에 초당 약 30번 알린다(설정 화면의 미리 듣기 제외, 부위 반응 대사는 포함)
      if ((!ev.preview || ev.reaction) && (lipTick++ & 1) === 0) api.emit('tts.lip', { v: Math.round(value * 1000) / 1000 });
    }, 16);
    clearInterval(st.progTimer);
    st.progTimer = setInterval(() => sendPlayback('progress', cur), 200);
  }

  function posMs(cur) { return Math.max(0, Math.round((st.ctx.currentTime - cur.startAt) * 1000)); }

  function sendPlayback(event, cur, reason) {
    const ev = cur.ev;
    const msg = { type: 'tts_playback', event, utt_id: ev.audioId || 'preview', pos_ms: posMs(cur) };
    if (event === 'start') Object.assign(msg, { text: ev.text, words: ev.words || [], duration_ms: ev.durationMs });
    if (event === 'end') msg.reason = reason;
    sendJson(msg);
  }

  function finish(cur, reason) {
    if (cur.done) return;
    cur.done = true;
    if (st.cur === cur) {
      st.cur = null;
      clearInterval(st.lipTimer); clearInterval(st.progTimer);
      window.dispatchEvent(new CustomEvent('lipsync', { detail: { value: 0 } }));
      if (!cur.ev.preview || cur.ev.reaction) api.emit('tts.lip', { v: 0 });
    }
    sendPlayback('end', cur, reason);
    const { ev } = cur;
    if (!ev.preview) api.emit('tts.stopped', { turnId: ev.turnId, audioId: ev.audioId, reason });
    if (!st.cur) {
      if (st.queue.length) playNext();
      else window.dispatchEvent(new CustomEvent('tts-state', { detail: { playing: false, reason } }));
    }
  }

  function stopCurrent(reason) {
    const cur = st.cur;
    if (!cur) return;
    const t = st.ctx.currentTime;
    try {
      cur.fade.gain.setValueAtTime(cur.fade.gain.value, t);
      cur.fade.gain.linearRampToValueAtTime(0, t + 0.08);
      cur.src.onended = null;
      cur.src.stop(t + 0.085);
    } catch { /* 이미 끝남 */ }
    finish(cur, reason);
  }

  function stopAll(reason) {
    st.queue = [];
    stopCurrent(reason);
  }

  // ---------- 버스 ----------
  api.on((ev) => {
    switch (ev.type) {
      case 'tts.audio': enqueue(ev); break;
      case 'tts.stop': stopAll('stopped'); break;
      case 'voice.mic': applyMic(ev.on, ev.epoch); break;
      case 'voice.endpoint': connect(); break;
      case 'settings.changed':
        if (ev.key === 'voice.volume') setVolume(ev.value);
        else if (ev.key === 'mic.deviceId') {
          st.deviceId = ev.value || 'default';
          if (st.capturing) { stopCapture('device'); if (st.micOn) startCapture(); }
        } else if (ev.key === 'voice.outputEnabled' && ev.value === false) stopAll('stopped');
        break;
      default:
    }
  });

  window.addEventListener('beforeunload', () => { stopCapture('unload'); stopAll('stopped'); });

  // 디버그·테스트용
  window.voiceClient = {
    state: () => ({
      wsReady: st.wsReady, micOn: st.micOn, capturing: st.capturing, epoch: st.epoch, seq: st.seq,
      playing: !!st.cur, queue: st.queue.length, volume: st.volume,
      trackStates: (st.stream ? st.stream.getTracks() : (st.lastTracks || [])).map((t) => t.readyState),
    }),
    stop: () => stopAll('stopped'),
    _st: st,
  };

  connect();
})();
