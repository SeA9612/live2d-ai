'use strict';
const api = window.live2dai;
const log = document.getElementById('log');
const stateEl = document.getElementById('state');
const STATE_LABEL = { idle: '대기', listening: '듣는 중', thinking: '생각 중…', speaking: '말하는 중', working: '처리 중', done: '완료', error: '문제 발생' };

function add(role, text, source) {
  const d = document.createElement('div');
  d.className = `msg ${role}${source === 'voice' ? ' voice' : ''}`;
  d.textContent = text;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}

let settings = {};
function pill(id, key, onLabel, offLabel) {
  const el = document.getElementById(id);
  const on = Boolean(settings[key]);
  el.textContent = on ? onLabel : offLabel;
  el.classList.toggle('off', id === 'focus' ? false : !on);
  el.onclick = () => api.rpc('settings.set', { key, value: !settings[key] });
}
function renderPills() {
  pill('mic', 'mic.enabled', '🎤 마이크 켜짐', '🎤 마이크 꺼짐');
  pill('out', 'voice.outputEnabled', '🔊 음성 켜짐', '🔇 음성 꺼짐');
  pill('focus', 'focusMode', '🎯 집중 모드 켜짐', '집중 모드 꺼짐');
}

api.on((ev) => {
  if (ev.type === 'chat.message') add(ev.role, ev.text, ev.source);
  else if (ev.type === 'char.state') stateEl.textContent = STATE_LABEL[ev.state] || ev.state;
  else if (ev.type === 'voice.partial') stateEl.textContent = `듣는 중: ${ev.text}`;
  else if (ev.type === 'settings.changed') { settings[ev.key] = ev.value; renderPills(); }
  else if ((ev.type === 'app.notice' && !ev.viaChat) || ev.type === 'memory.notice') add('system', ev.message || ev.text || '');
});

document.getElementById('f').onsubmit = (e) => {
  e.preventDefault();
  const t = document.getElementById('t');
  const text = t.value.trim();
  if (!text) return;
  api.emit('user.text', { text });
  t.value = '';
};

api.rpc('chat.history').then((h) => {
  const hasPast = h.some((x) => x.past);
  if (hasPast) add('system', '— 지난 대화 —');
  let nowShown = false;
  for (const m of h) {
    if (hasPast && !m.past && !nowShown) { add('system', '— 지금 —'); nowShown = true; }
    add(m.role, m.text, m.source);
  }
});
api.rpc('settings.all').then((s) => { settings = s; renderPills(); });
