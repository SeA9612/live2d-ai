'use strict';
// 마이크·목소리 설정 화면(카테고리 8·9). 설정은 settings.set으로 저장하고 바로 적용된다.
const api = window.live2dai;
const $ = (id) => document.getElementById(id);
let values = {};
let status = {};

const STATE_TEXT = { ready: '준비됨', loading: '준비 중', error: '오류', off: '꺼짐', running: '실행 중', starting: '시작 중', restarting: '다시 시작 중' };

function msg(t) { $('msg').textContent = t || ''; }

async function save(key, value) {
  try { await api.rpc('settings.set', { key, value }); values[key] = value; } catch (e) { msg(`저장하지 못했습니다: ${e.message}`); }
}

function renderStatus() {
  const s = status;
  $('badges').innerHTML = '';
  for (const [k, label] of [['stt', '듣기'], ['tts', '말하기']]) {
    const span = document.createElement('span');
    span.textContent = `${label}: ${STATE_TEXT[s[k]] || s[k] || '-'}`;
    span.className = s[k] === 'ready' ? 'status-ok' : (s[k] === 'error' ? 'status-bad' : '');
    $('badges').appendChild(span);
  }
  $('statusNote').textContent = s.error ? s.error : (s.sttNote || (s.sttDevice ? `인식 장치: ${s.sttDevice}` : ''));
  $('restart').hidden = s.sidecar !== 'error';

  const on = !!values['mic.enabled'];
  const err = s.mic === 'error';
  $('micState').textContent = !on ? '꺼짐 — 아무것도 듣지 않아요' : (err ? '오류 — 마이크를 열 수 없어요' : '켜짐 — 듣고 있어요');
  $('micState').className = `mic-state ${!on ? '' : (err ? 'status-bad' : 'status-ok')}`;
  $('micToggle').textContent = on ? '마이크 끄기' : '마이크 켜기';
  const cap = s.capture;
  let help = '끄면 마이크 장치를 바로 놓고, 듣던 내용도 모두 버립니다.';
  if (cap && cap.state === 'error') help = `${cap.message} — 장치 선택과 Windows 마이크 권한을 확인해 주세요.`;
  else if (cap && cap.settings) help += ` 에코 제거: ${cap.settings.echoCancellation ? '켜짐' : '꺼짐(스피커 소리를 다시 들을 수 있음)'}`;
  $('micHelp').textContent = help;
  if (!on) $('meter').style.width = '0%';
}

function renderValues() {
  $('output').checked = !!values['voice.outputEnabled'];
  $('volume').value = values['voice.volume'];
  $('volVal').textContent = `${Math.round(values['voice.volume'] * 100)}%`;
  $('rate').value = values['voice.rate'];
  $('rateVal').textContent = `${Number(values['voice.rate']).toFixed(2)}배`;
  $('shortcut').textContent = values['mic.shortcut'] || '없음';
  if (document.activeElement !== $('fishKey')) $('fishKey').value = values['voice.fishApiKey'] || '';
  renderStatus();
}

async function loadDevices() {
  const sel = $('device');
  let list = [];
  try { list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); } catch { /* 무시 */ }
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = 'default'; def.textContent = 'Windows 기본 마이크';
  sel.appendChild(def);
  list.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications').forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `마이크 ${i + 1}`;
    sel.appendChild(o);
  });
  sel.value = values['mic.deviceId'] || 'default';
  if (sel.value !== (values['mic.deviceId'] || 'default')) sel.value = 'default';
}

const ALIAS = { sapi: 'sapi5', winrt: 'winrt_onecore' };

async function loadEngines() {
  const sel = $('engine');
  try {
    const engines = await api.rpc('voice.listEngines');
    sel.innerHTML = '';
    for (const e of engines) {
      const o = document.createElement('option');
      o.value = e.id;
      o.textContent = `${e.name}${e.available ? '' : ' (사용 불가)'}`;
      o.disabled = !e.available;
      sel.appendChild(o);
    }
    const cur = ALIAS[values['voice.engine']] || values['voice.engine'];
    sel.value = cur;
    if (sel.value !== cur && engines[0]) sel.value = engines[0].id;
    await loadVoices();
  } catch (e) {
    sel.innerHTML = '<option>음성 보조 프로그램 준비 중…</option>';
    setTimeout(loadEngines, 2000);
  }
}

async function loadVoices() {
  const sel = $('voice');
  try {
    const r = await api.rpc('voice.listVoices', { engine: $('engine').value });
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = ''; auto.textContent = '자동(한국어 음성)';
    sel.appendChild(auto);
    for (const v of r.voices) {
      const o = document.createElement('option');
      o.value = v.id; o.textContent = `${v.name} (${v.lang})`;
      sel.appendChild(o);
    }
    sel.value = values['voice.voiceId'] || '';
    if (sel.value !== (values['voice.voiceId'] || '')) sel.value = '';
  } catch (e) { msg(`목소리 목록을 불러오지 못했습니다: ${e.message}`); }
}

$('micToggle').onclick = () => save('mic.enabled', !values['mic.enabled']).then(renderStatus);
$('device').onchange = () => save('mic.deviceId', $('device').value);
$('output').onchange = () => save('voice.outputEnabled', $('output').checked);
$('engine').onchange = async () => { await save('voice.engine', $('engine').value); await save('voice.voiceId', ''); loadVoices(); };
$('voice').onchange = () => save('voice.voiceId', $('voice').value);
$('fishKey').onchange = async () => {
  await save('voice.fishApiKey', $('fishKey').value.trim());
  msg($('fishKey').value.trim() ? 'Fish Audio 키를 저장했습니다.' : 'Fish Audio 키를 지웠습니다.');
  setTimeout(loadEngines, 500);
};
$('volume').oninput = () => { $('volVal').textContent = `${Math.round($('volume').value * 100)}%`; save('voice.volume', Number($('volume').value)); };
$('rate').oninput = () => { $('rateVal').textContent = `${Number($('rate').value).toFixed(2)}배`; };
$('rate').onchange = () => save('voice.rate', Number($('rate').value));
$('preview').onclick = async () => {
  msg('목소리를 만드는 중…');
  try {
    const r = await api.rpc('voice.preview', { engine: $('engine').value, voiceId: $('voice').value, rate: Number($('rate').value) });
    msg(r.fallbackFrom ? `선택한 엔진이 실패해 ${r.engine}로 대신 읽었습니다.` : '캐릭터 창에서 재생합니다.');
  } catch (e) { msg(`미리 듣기 실패: ${e.message}`); }
};
$('stop').onclick = () => api.rpc('voice.stopSpeaking');
$('restart').onclick = () => api.rpc('voice.restart');

api.on((ev) => {
  if (ev.type === 'settings.changed') {
    values[ev.key] = ev.value;
    if (ev.key.startsWith('voice.') || ev.key.startsWith('mic.')) renderValues();
  } else if (ev.type === 'voice.status') {
    status = ev; renderStatus();
    if (ev.tts === 'ready' && !$('engine').options.length) loadEngines();
  } else if (ev.type === 'mic.audioLevel' && values['mic.enabled']) {
    $('meter').style.width = `${Math.round((ev.level || 0) * 100)}%`;
  }
});

(async () => {
  values = await api.rpc('settings.all');
  try {
    status = await api.rpc('voice.status');
    $('scHelp').textContent = status.shortcutRegistered ? '어디서든 누르면 켜고 끕니다.' : '등록되지 않았습니다(다른 프로그램이 사용 중일 수 있음).';
  } catch { status = { stt: 'error', tts: 'error', error: '음성 모듈이 없습니다' }; }
  renderValues();
  loadDevices();
  loadEngines();
  if (navigator.mediaDevices) navigator.mediaDevices.ondevicechange = loadDevices;
})();
