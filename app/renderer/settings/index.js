'use strict';
// 설정 창 틀: 왼쪽 목록에서 각 팀의 설정 화면(iframe)을 연다.
// 아직 만들어지지 않은 화면은 "준비 중"으로 표시한다.
const PAGES = [
  ['general', '일반·표시'],
  ['llm', 'AI 연결'],
  ['persona', '성격'],
  ['memory', '기억'],
  ['voice', '마이크·목소리'],
  ['screen', '화면 함께 보기'],
  ['proactive', '먼저 말 걸기·집중'],
  ['parts', '외형·움직임'],
];

const nav = document.getElementById('nav');
const frame = document.getElementById('frame');
const buttons = {};

for (const [id, label] of PAGES) {
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = () => show(id);
  nav.appendChild(b);
  buttons[id] = b;
}

async function exists(url) {
  try {
    const r = await fetch(url, { method: 'GET' });
    return r.ok;
  } catch { return false; }
}

// 화면 안에 적용하지 않은 변경이 있으면 그 화면이 이동을 막고 선택지를 보여 준다.
// 사용자가 고른 뒤 'l2d-leave-ok'를 보내면, 하려던 이동(pendingPage)을 이어 가거나 창을 닫는다.
let pendingPage = null;
let currentPage = null;

async function show(id) {
  if (!buttons[id]) id = 'general';
  pendingPage = id;
  const url = `${id}.html`;
  frame.src = (await exists(url)) ? url : `missing.html?page=${encodeURIComponent(buttons[id].textContent)}`;
}

frame.addEventListener('load', () => {
  if (pendingPage) currentPage = pendingPage;
  pendingPage = null;
  for (const [k, b] of Object.entries(buttons)) b.classList.toggle('on', k === currentPage);
});

window.addEventListener('message', (e) => {
  if (!e.data) return;
  if (e.data.type === 'l2d-leave-cancel') { pendingPage = null; return; } // "계속 편집"
  if (e.data.type !== 'l2d-leave-ok') return;
  if (pendingPage && pendingPage !== currentPage) show(pendingPage);
  else window.live2dai.rpc('ui.closeSettings');
});

const params = new URLSearchParams(location.search);
show(params.get('page') || 'general');
window.live2dai.onSettingsPage((page) => show(page));
