'use strict';
// 실제 Electron + 실제 음성 보조 프로세스로 캐릭터 창 음성 기능을 자동 점검한다.
// 사용자 PC 배려: 창을 띄우지 않고(show:false, 포커스 안 뺏음), 재생은 짧은 문장·음량 10%. 설정은 임시 폴더.
// 실행: npx electron tests/voice/electron-harness.js
const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');
process.env.LIVE2D_AI_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'live2dai-voice-'));

const { app, BrowserWindow, globalShortcut } = require('electron');
app.setPath('userData', path.join(process.env.LIVE2D_AI_BASE, 'userData'));
const bus = require('../../app/main/core/bus');
const settings = require('../../app/main/core/settings');
const paths = require('../../app/main/core/paths');
const ipc = require('../../app/main/core/ipc');
const { createVoice } = require('../../app/main/voice');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { steps: {}, errors: [] };
const busLog = [];
bus.on('*', (ev) => { if (ev.type !== 'mic.audioLevel') busLog.push(ev); });

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`시간 초과: ${label}`);
}

async function main() {
  settings.load();
  settings.set('voice.engine', 'winrt_onecore');
  settings.set('voice.volume', 0.1);
  settings.set('mic.shortcut', 'Ctrl+Alt+Shift+F9'); // 사용 중인 단축키를 가로채지 않도록 시험용 키
  const ctx = { bus, settings, paths, ipc, modules: {} };
  ipc.init(ctx);
  const voice = createVoice(ctx, { voiceDir: path.join(ROOT, 'voice'), globalShortcut, log: (...a) => console.log('[voice]', ...a) });
  const sidecarMsgs = [];
  voice._client.on('message', (m) => { if (m.type === 'transcript' || m.type === 'vad') sidecarMsgs.push({ t: Date.now(), ...m }); });

  const win = new BrowserWindow({
    width: 520, height: 520, show: false, focusable: false,
    webPreferences: { preload: path.join(ROOT, 'app', 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.__role = 'character';
  await win.loadFile(path.join(ROOT, 'app', 'renderer', 'character', 'audio', 'test.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  const state = () => js('window.voiceClient.state()');

  const t0 = Date.now();
  await waitFor(() => voice.status().stt === 'ready' && voice.status().tts === 'ready', 60000, 'STT/TTS 준비');
  report.steps.ready_ms = Date.now() - t0;
  report.steps.status = voice.status();
  await waitFor(async () => (await state()).wsReady, 10000, '렌더러 WS 연결');

  // 1) 마이크 수집
  try {
    await waitFor(async () => (await state()).capturing, 10000, '마이크 시작');
    const s1 = await state();
    await sleep(1000);
    const s2 = await state();
    const cap = busLog.filter((e) => e.type === 'voice.capture').at(-1);
    report.steps.mic = { framesPerSec: s2.seq - s1.seq, capture: cap && { state: cap.state, label: cap.label, settings: cap.settings } };
  } catch (e) {
    const cap = busLog.filter((x) => x.type === 'voice.capture').at(-1);
    report.steps.mic = { error: e.message, capture: cap };
  }
  report.steps.shortcutRegistered = globalShortcut.isRegistered(settings.get('mic.shortcut'));

  // 2) 미리듣기 재생 + 입 모양 신호
  await js('window.__voiceTest.lipsync = 0; window.__voiceTest.lipsyncMax = 0; window.__voiceTest.ttsState = []');
  const pv = await voice.preview({ text: '안녕! 반가워.' });
  await sleep(300);
  await waitFor(async () => { const r = await js('window.__voiceTest.ttsState'); return r.includes(false); }, pv.durationMs + 5000, '미리듣기 끝');
  const rec = await js('({ n: window.__voiceTest.lipsync, max: window.__voiceTest.lipsyncMax, st: window.__voiceTest.ttsState })');
  report.steps.preview = { durationMs: pv.durationMs, engine: pv.engine, lipsyncEvents: rec.n, lipsyncPerSec: Math.round(rec.n / (pv.durationMs / 1000)), lipsyncMax: rec.max, ttsState: rec.st };

  // 3) 대화 흐름: tts.request → tts.audio → 재생(tts.playing/tts.stopped). 재생 중 마이크에 들어온 결과도 기록(에코 확인)
  const mark = busLog.length;
  const markSc = sidecarMsgs.length;
  const turnId = bus.newTurn();
  const reqAt = Date.now();
  bus.emitEvent('tts.request', { turnId, text: '오늘은 맑은 날이에요.' });
  const playing = await waitFor(() => busLog.slice(mark).find((e) => e.type === 'tts.playing'), 8000, 'tts.playing');
  const stopped = await waitFor(() => busLog.slice(mark).find((e) => e.type === 'tts.stopped'), 15000, 'tts.stopped');
  await sleep(1500);
  const during = sidecarMsgs.slice(markSc).filter((m) => m.type === 'transcript');
  report.steps.flow = {
    requestToPlayingMs: playing.ts - reqAt, stoppedReason: stopped.reason, audioIdMatch: playing.audioId === stopped.audioId,
    micTranscriptsDuringPlayback: during.map((m) => ({ text: m.text, kind: m.kind, flags: m.flags, filtered: m.filtered })),
    voiceFinalEmitted: busLog.slice(mark).filter((e) => e.type === 'voice.final').map((e) => e.text),
  };

  // 4) 재생 중 정지
  const mark2 = busLog.length;
  const turn2 = bus.newTurn();
  bus.emitEvent('tts.request', { turnId: turn2, text: '이 문장은 꽤 길어서 끝까지 읽기 전에 멈춰야 합니다. 멈추는 데 걸리는 시간을 재고 있어요.' });
  await waitFor(() => busLog.slice(mark2).find((e) => e.type === 'tts.playing'), 8000, 'tts.playing 2');
  await sleep(500);
  const stopAt = Date.now();
  voice.stopSpeaking();
  const st2 = await waitFor(() => busLog.slice(mark2).find((e) => e.type === 'tts.stopped'), 3000, 'tts.stopped 2');
  const after = await state();
  report.steps.stop = { stopToStoppedMs: st2.ts - stopAt, reason: st2.reason, playingAfter: after.playing };

  // 5) 마이크 끄기 → 장치 해제, 다시 켜기
  const epochBefore = voice.epoch;
  settings.set('mic.enabled', false);
  await sleep(600);
  const off = await state();
  settings.set('mic.enabled', true);
  let on = null;
  try { await waitFor(async () => (await state()).capturing, 8000, '마이크 재시작'); on = await state(); } catch (e) { on = { error: e.message }; }
  settings.set('mic.enabled', false);
  await sleep(300);
  report.steps.micOff = {
    epochBefore, epochAfter: voice.epoch, capturingAfterOff: off.capturing, trackStatesAfterOff: off.trackStates,
    rendererEpoch: off.epoch, restarted: on && on.capturing, finalStatus: voice.status().mic,
  };

  // 6) 설정 화면(voice.html) 표시·조작 확인 (창은 숨김)
  ipc.handle('settings.all', () => settings.all());
  ipc.handle('settings.set', ({ key, value }) => settings.set(key, value));
  const sw = new BrowserWindow({ show: false, width: 900, height: 800, webPreferences: { preload: path.join(ROOT, 'app', 'preload.js'), contextIsolation: true } });
  await sw.loadFile(path.join(ROOT, 'app', 'renderer', 'settings', 'voice.html'));
  const sjs = (c) => sw.webContents.executeJavaScript(c);
  await waitFor(() => sjs("document.getElementById('voice').options.length > 1 && document.getElementById('device').options.length > 0"), 10000, '설정 화면 목소리 목록');
  const before = await sjs(`({ mic: document.getElementById('micState').textContent, badges: document.getElementById('badges').textContent,
    engines: [...document.getElementById('engine').options].map(o => o.value), voices: [...document.getElementById('voice').options].map(o => o.textContent),
    shortcut: document.getElementById('shortcut').textContent, devices: document.getElementById('device').options.length })`);
  await sjs("document.getElementById('micToggle').click()");
  await sleep(500);
  await sjs("document.getElementById('volume').value = '0.55'; document.getElementById('volume').dispatchEvent(new Event('input'))");
  await sleep(300);
  report.steps.settingsPage = { ...before, micAfterClick: settings.get('mic.enabled'), volumeAfter: settings.get('voice.volume'),
    micTextAfter: await sjs("document.getElementById('micState').textContent") };
  settings.set('mic.enabled', false);
  sw.destroy();
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (e) {
    report.errors.push(String(e && e.stack || e));
  }
  console.log('HARNESS_REPORT ' + JSON.stringify(report));
  bus.emitEvent('app.quitting', {});
  await sleep(2500);
  app.exit(0);
});
app.on('window-all-closed', () => {});
