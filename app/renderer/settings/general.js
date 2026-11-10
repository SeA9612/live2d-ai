'use strict';
const api = window.live2dai;

const FIELDS = [
  { key: 'character.name', type: 'text', label: '캐릭터 이름', help: '이 이름으로 부르면 대답합니다.' },
  { key: 'mic.enabled', type: 'bool', label: '마이크 듣기', help: '끄면 음성 인식과 음성 명령이 모두 멈춥니다. 다시 켜기: 이 스위치, 트레이 메뉴, 단축키(Ctrl+Alt+M).' },
  { key: 'voice.outputEnabled', type: 'bool', label: '음성으로 답하기', help: '끄면 채팅으로만 답합니다. 마이크와는 별개입니다.' },
  { key: 'window.alwaysOnTop', type: 'bool', label: '항상 위에 표시', help: '끄면 다른 창 뒤로 갈 수 있습니다.' },
  { key: 'window.clickThrough', type: 'bool', label: '캐릭터까지 클릭 통과', help: '켜면 캐릭터를 눌러도 뒤의 창이 눌립니다.' },
  { key: 'window.fullscreenHide', type: 'bool', label: '전체화면일 때 숨기기 (끄면 전체화면 중에도 표시)', help: '켜 두면 게임·영상 전체화면 중에는 숨고 끝나면 돌아옵니다. 끄면 전체화면 위에도 계속 보입니다.' },
  { key: 'window.roam', type: 'bool', label: '자동으로 돌아다니기', help: '켜면 화면 안과 모니터 사이를 걸어 다닙니다.' },
  { key: 'window.scale', type: 'range', min: 0.3, max: 3, step: 0.05, label: '캐릭터 크기' },
];

const rows = document.getElementById('rows');
let values = {};

function render() {
  rows.innerHTML = '';
  for (const f of FIELDS) {
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('label');
    label.textContent = f.label;
    if (f.help) { const s = document.createElement('small'); s.textContent = f.help; label.appendChild(s); }
    row.appendChild(label);
    let input;
    if (f.type === 'bool') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = Boolean(values[f.key]);
      input.onchange = () => save(f.key, input.checked);
    } else if (f.type === 'range') {
      input = document.createElement('input');
      Object.assign(input, { type: 'range', min: f.min, max: f.max, step: f.step, value: values[f.key] });
      const out = document.createElement('span');
      out.textContent = `${Math.round(values[f.key] * 100)}%`;
      input.oninput = () => { out.textContent = `${Math.round(input.value * 100)}%`; };
      input.onchange = () => save(f.key, Number(input.value));
      row.appendChild(out);
    } else {
      input = document.createElement('input');
      input.type = 'text';
      input.value = values[f.key] || '';
      input.onchange = () => save(f.key, input.value.trim() || '히요리');
    }
    input.id = f.key;
    row.appendChild(input);
    rows.appendChild(row);
  }
}

async function save(key, value) {
  try {
    await api.rpc('settings.set', { key, value });
    values[key] = value;
  } catch (err) {
    alert(`저장하지 못했습니다: ${err.message}`);
    render();
  }
}

api.on((ev) => {
  if (ev.type === 'settings.changed' && FIELDS.some((f) => f.key === ev.key)) {
    values[ev.key] = ev.value;
    render();
  }
});

document.getElementById('openChat').onclick = () => api.rpc('ui.open', { what: 'chat' });

api.rpc('settings.all').then((v) => { values = v; render(); });
