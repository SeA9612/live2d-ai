'use strict';
// 음성 시험 화면 동작. 자동 시험(tests/voice/electron-harness.js)도 window.__voiceTest 기록을 읽는다.
const api = window.live2dai;
const logEl = document.getElementById('log');
const rec = { lipsync: 0, lipsyncMax: 0, ttsState: [], events: [] };
window.__voiceTest = rec;

function log(t) {
  logEl.textContent += `${new Date().toLocaleTimeString()} ${t}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

window.addEventListener('lipsync', (e) => {
  rec.lipsync += 1;
  rec.lipsyncMax = Math.max(rec.lipsyncMax, e.detail.value);
  document.getElementById('lip').style.width = `${Math.round(e.detail.value * 100)}%`;
});
window.addEventListener('mic-level', (e) => { document.getElementById('mic').style.width = `${Math.round(e.detail.level * 100)}%`; });
window.addEventListener('tts-state', (e) => { rec.ttsState.push(e.detail.playing); log(`tts-state playing=${e.detail.playing}`); });

api.on((ev) => {
  if (['voice.final', 'voice.partial', 'voice.stopKeyword', 'voice.status', 'voice.mic', 'tts.stop', 'voice.vad', 'app.notice'].includes(ev.type)) {
    rec.events.push(ev);
    if (ev.type === 'voice.status') {
      document.getElementById('state').textContent = `보조 ${ev.sidecar} / 인식 ${ev.stt} (${ev.sttDevice || '-'}) / 합성 ${ev.tts} / 마이크 ${ev.mic}`;
    } else if (ev.type !== 'voice.vad') log(`${ev.type} ${ev.text || ev.keyword || ev.message || (ev.on !== undefined ? `on=${ev.on} epoch=${ev.epoch}` : '')}`);
  }
});

document.getElementById('toggle').onclick = () => api.rpc('voice.toggleMic');
document.getElementById('speak').onclick = () => api.rpc('voice.preview', {}).then((r) => log(`미리듣기 ${r.engine} ${r.durationMs}ms`), (e) => log(`실패 ${e.message}`));
document.getElementById('stop').onclick = () => api.rpc('voice.stopSpeaking');
api.rpc('voice.status').then((s) => { document.getElementById('state').textContent = `보조 ${s.sidecar} / 인식 ${s.stt} / 합성 ${s.tts} / 마이크 ${s.mic}`; });
